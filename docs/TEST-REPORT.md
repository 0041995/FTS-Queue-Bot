# 测试报告 v1.9.0

日期：2026-12-19（Asia/Shanghai）。目标版本：v1.9.0（原 v1.8.6）。环境：Windows 开发机，Node v25.2.1；最终验证由 lead 在 2026-12-19 约 21:37–21:39 完成，文档代理在 21:39:45 复核了最终 `dist/SHA256SUMS.txt`（10/10 条匹配）。

> **状态：最终数字已由 lead 回填。** 所有自动测试都不发送真实链上交易；真实链只做只读调用。没有执行/没有验证的事项列在第 5 节，不写成通过。

## 1. 最终命令与结果（已回填）

| 命令 | 最终结果 | 说明 / 备注 |
|---|---|---|
| `node build/build-extension.mjs --verify` | **OK**：v1.9.0，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；zip 38084 B、sha256 `fabcb05dfa01e481e87a598a172bc5b79d1658a03d6b8c6616408ea41b340ac8`；crx 38677 B、sha256 `2f8b37b0cfff71a6b8cf5cde724c163c231181dad974c8c1e8d7bc13d10b2372` | lead 在 21:37 最终验证；不需要签名私钥 |
| `node build/build-v9.mjs` | **成功**（lead，21:37） | 用 esbuild 重新生成 `src/v9.js`（入库）；最终 `src/v9.js` 140,768 B，mtime 21:38:36 |
| `python build/build.py` | **成功**（lead，21:37） | 最终产物：`autofts.sh` 483,471 B（sha256 `7df742465daa9d56aeaba0fc859748a31697819ebf57d68df3f45eee046eea77`）、`autofts.ps1` 507,778 B（sha256 `de86be3404fe30f33f90ea7c909c8c4bd39bcbd0e15ac2ec5dff9f3e193c15c0`）、`SHA256SUMS.txt` 830 B。最终 dist mtime 21:38:37 |
| `dist/SHA256SUMS.txt` 逐项重算 | **10/10 条匹配**（5 个系统脚本/更新器 + 5 个扩展附件：crx、zip、extension-id.txt/json、公钥） | 文档代理 21:39:45 在最终构建上复核；`dist/extension/**` 解压目录不在校验清单 |
| `node test/run-all.js` | **20/20 项全部 PASS**（exit 0；含旧 19 项 + `v9-engine.test.mjs`、`release-consistency`） | lead 在 21:37 最终构建后执行；测试输出未入库，可重跑复现 |
| `node --test test/v9-engine.test.mjs` | **6 tests / 6 pass / 0 fail / 0 skipped**，约 3.6 s | lead 最终运行；含真实系统受管浏览器、V9 + FStar 页面上下文许可（browser test 约 2.2 s） |
| `node --check src/core.js src/v9.js`；PowerShell Parser errors=0；Git Bash `bash -n dist/autofts.sh` | **全部通过**（exit 0 / errors=0） | lead 最终验证；语法检查不等同于功能测试 |
| 扩展自身测试（extension/test） | **37/37 通过**（ext-migrate 报告，lead 转述） | 由 ext-migrate 运行；不是文档代理独立执行 |
| `node test/sim/scenarios.js` / `node test/sim/modes.js` | **本次最终验证未运行**（未计入 20/20） | 旧 V8 模拟链场景；本次升级未把它们作为通过项 |
| `node test/real/bench.js` / `node test/real/stress-real.js` | **本次未运行** | 旧 V8 基准压测；不作为 v1.9.0 证据 |
| 真实 live 入场 / 真实许可 POST | **未执行** | V9 与 FStar 均未发送真实交易、未直接调用真实许可 POST；见第 3、5 节 |
| 真实链只读核对 | **已做（只读，时点快照）**，记录见第 3 节 | V9 2026-12-19 快照；FStar 2026-12-19 约 20:57（block 约 140261504）；不是自动测试计数，也不是 live 通过 |

**回填说明**：以上最终数字由 lead 在 2026-12-19 21:37 最终构建/测试后提供；未运行或未验证的事项已明确写为「未运行 / 未验证」，不当作通过。

### 1.1 文档代理复跑与交叉校验记录（2026-12-19，供参考）

以下是文档代理在本机实际执行过的记录（部分在最终构建前的时点），用于交叉印证；**最终数字以上方第 1 节 lead 的最终回填为准**：

| 命令 | 实际结果 | 环境 / 备注 |
|---|---|---|
| `node --test test/v9-engine.test.mjs` | **6 tests / 6 pass / 0 fail / 0 skipped**，duration 3668.636 ms | Node v25.2.1，Windows；测试只访问 127.0.0.1 的 mock 服务，不发真实交易。6 项：V9 许可链 + FStar 24h 会话复用、许可 round 不一致拒绝、无 TTY 人工答案文件验证码、FStar `CAPTCHA_FAILED` 后 `refresh {room}`、同一浏览器进程分别完成 V9 与 FStar 页面上下文许可、ZIP 解压防穿越 / Chrome for Testing 元数据 / 显式路径解析 |
| `node build/build-extension.mjs --verify` | **verify OK**：v1.9.0，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；zip 38084 B（sha256 `fabcb05dfa01e481e87a598a172bc5b79d1658a03d6b8c6616408ea41b340ac8`）；crx 38677 B（sha256 `2f8b37b0cfff71a6b8cf5cde724c163c231181dad974c8c1e8d7bc13d10b2372`） | 扩展构建/校验；若 ext-migrate 之后重打包，以最终产物为准 |
| `config.example.json` JSON 解析 + 与 `git show HEAD:config.example.json` 字段对比 | 可解析；旧 45 个字段 0 缺失；新增 24 个字段 | 见第 4 节 |
| GET `https://fatris.fans/fstar/portal-live.json`；GET `/fstar/assets/index-B80kZMwM.js` | `live:true`、`launchedAt:"2026-12-16T23:11:11+08:00"`；bundle 1,113,381 字节，sha256 `6b4aaf0cfdb4ca987aeb00c9535fdadd10349d6538fc2eda67c9a00a951bd2ef` | 只读 GET；时点值 |
| `node test/run-all.js` | **20/20 项全部 PASS**（旧 19 项 + `v9-engine.test.mjs`；包括 `release-consistency`） | 文档代理约 21:23 实际运行，退出码 0；输出末行「✅ 全部 20 项测试通过」 |
| `dist/SHA256SUMS.txt` 逐项重算 | **10/10 条匹配**（5 个系统脚本/更新器 + 5 个扩展附件：crx、zip、extension-id.txt/json、公钥） | 文档代理先对 21:19:30 构建校验，随后在最终 21:38:37 构建上再次复核通过；`dist/extension/**` 不在清单 |
| `bash -n dist/autofts.sh`（Git Bash）；`node --check src/core.js / src/v9.js / src/probe.js` | 全部 exit 0 | 语法检查；不等同于功能测试 |

**未由文档代理运行**：`python build/build.py`、`node build/build-v9.mjs`（会改 `dist/` / `src/v9.js`，由 lead 执行）、扩展自身测试、真实 live。模拟链与真实链只读记录的状态见第 1、3 节。

## 2. 测试覆盖方案（按模块）

以下为 v1.9.0 应覆盖的范围与对应证据类型；最终哪些测试已经实现、叫什么名字、通过多少，以最终仓库与回填结果为准。

### 2.1 旧仓库单元测试回归

- `test/sendtx-nonce.js`、`approve-guard.js`、`claims-flex.js`、`semaphore-concurrency.js`、`rate-limits.js`、`node-pool.js`、`node-and-install.js`、`alignment-fatris.js`、`wallet-crypto.js`、`auto-encrypt.js`、`web-sync.js`、`trade.js`、`daily-limit.js`、`safety-guards.js`、`update-vercmp.js`、`dep-install.js`、`release-consistency.js`、`perf-guards.js` 等（最终清单以 `test/run-all.js` 为准）。
- v1.9.0 改动 `core.js` 的配置、入场、风控与每日计数、`QUEUE_ABI`、FStar 读取后，旧测试中受影响的断言应同步或由新测试覆盖；**旧测试通过只证明其断言范围，不代表 V9/FStar 语义已覆盖**。
- 旧测试针对 V8 的领取 / 矿机 / 买卖仍只证明旧行为；不把它们当 V9 兼容证据。

### 2.2 V9 入场路径

- **配置默认值**：`QUEUE_ADDR` 默认 V9；旧 `config.json` 显式旧值不被自动覆盖；新增键默认值与 `config.example.json` 一致。
- **链上读取与风控**：`expectedRound`、`roomConfigs`、`roundInfo`、`circuitTripped` 读取；熔断 true 不发起入场；读取失败 fail-closed；V9 与 FStar 风控相互独立。
- **许可链**：`/api/entry-permit` 的 `challenge → personal_sign → session → permit`；mock 服务端验签；错误码/重试边界；`permit.round` 与 `expectedRound` 不一致时跳过；响应不完整时不发交易；`SPECIAL`：V9 许可请求失败**不**回退到旧 `enterQueue`。
- **交易**：`enterQueueWithPermit(room, referrer, permit, signature)` 参数组装；发送/确认复用 `sendTx`；只有确认成功才 `recordEntry`；dry-run 不广播。
- **授权 / 每日限制**：旧 `ensureFunds` 与 `APPROVE_*` 上限仍生效；`DAILY_ENTRY_LIMIT` 的 V9 计数不变。
- **真实链只读**：地址/ABI/只读状态与官方 bundle 对齐；不发交易。

### 2.3 FStar 入场路径

- **配置**：`FSTAR_ENABLED` 默认 `true`；`FSTAR_ROOMS` 默认 `[0,1,2]`；`FSTAR_DAILY_ENTRY_LIMIT` 默认 `0`；`FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE` 默认官方值；`CHILD_*` 旧预留键已取消。
- **链上读取**：`expectedRound`、`getRoundInfo`、`roomConfigs`、`roundsRemainingToday`、`getUserRoundStatus`、`FStar circuitTripped`；房间未启用/今日无场次/已满/已参加/`state!=0` 时跳过。
- **许可**：`/api/fstar-permit` 的 `challenge → personal_sign → session → permit`；FStar 验证码刷新体为 `{room}`；拒绝 403 / CAPTCHA 时走验证码兜底；`permit.round` 与链上 `expectedRound(room)` 校验；FStar 无 referrer。
- **资金**：FTS 余额检查；`allowance` 不足时只授权本轮精确 `ticketFts` 给 FStar 队列（不做无限授权）；FTS 不足或授权失败只跳过 FStar。
- **每日计数**：`fstar-entry-counter.json` 独立于 `entry-counter.json`；`FSTAR_DAILY_ENTRY_LIMIT` 不占 V9 的 `DAILY_ENTRY_LIMIT`；dry-run 不入账。
- **交易**：`enterQueueWithPermit(room, permitTuple, signature)` 无 referrer；确认成功才 `recordFStarEntry`；FStar 失败不阻断同 tick 的 V9 流程。

### 2.4 浏览器 / 环境 / 扩展 / 验证码

- **配置与选择顺序**：`BROWSER_AUTO=false` 不启动浏览器；`BROWSER_PATH` 无效时告警并继续系统检测；无浏览器且 `BROWSER_AUTO_INSTALL=true` → 自动安装路径；安装失败/关闭 → 降级 Node 最小请求头并告警。
- **下载/解压（安装器）**：Chrome for Testing 元数据解析（win64 / linux64 x64）、重定向下载、zip-slip 防护、解压体积上限、`current.json` 缓存命中；Termux `pkg install -y chromium` 分支（可通过替身/单测）。**真实网络下载与真实 Termux 不在自动测试证据内**。
- **浏览器 / CDP**：受管浏览器启动、页面导航、环境画像应用、页面上下文许可请求、失败降级与 5 分钟停用；多账号按通道 + 账号隔离上下文；`BROWSER_STAGGER_MS` 确定性错峰；`BROWSER_ENV_VARY` 自洽（UA 与真实浏览器版本/OS 绑定，字段间一致）。
- **扩展**：`build-extension.mjs --verify`（固定 ID、manifest、ZIP 条目、CRX3 签名）；扩展自测（protocol / background / manifest）；`EXTENSION_MODE=auto` 失败降级 CDP-only；`on` 失败告警并停用受管浏览器后降级；`off` 禁用；Termux 强制 off。**真实浏览器 + 真实 fatris 页面加载未验证**。
- **验证码**：`manual`（TTY 提示 / 无 TTY 答案文件等待 + 超时暂停）、`local-command`（图片路径参数 → stdout 最后一行）、`external`（未配置 URL / 未显式 external 不启用；配置后请求端点）、`disabled`（立即暂停）；错误答案 → 刷新 → 重试；最多尝试 → 退避 → 暂停；暂停窗口内不提交；答案不进入日志/状态；临时文件清理。

### 2.5 构建与发行一致性

- `python build/build.py` 把 `src/v9.js` 内嵌进 `autofts.sh` / `autofts.ps1` 且保留旧五个产物 + `SHA256SUMS.txt`；扩展附件齐全时 `SHA256SUMS.txt` 还汇总 `autofts-extension-1.9.0.crx` / `.zip`、`extension-id.txt` / `.json`、`extension-public-key.pem`（`dist/extension/**` 不在清单）；`bash -n dist/autofts.sh`；`src/v9.js` 不含未替换的 `@@` 占位符（`build.py` 自身检查）。
- 版本 `1.9.0` 与 README / config 示例 / dist 产物 / 扩展 manifest / 扩展 ZIP/CRX 名一致。
- 扩展：`node build/build-extension.mjs --verify`（不需要签名私钥）。
- 注意：`dist/` 是构建产物，最终内容与 SHA256 以 lead 的最终构建为准；本报告不预先写入数值。

### 2.6 模拟链 / 真实链

- 旧模拟链场景（本地仿真 BSC + 仿真官网）在本次最终验证中**未运行**（见第 1、6 节）；如有新增 V9/FStar 模拟测试，以实际命令与结果为准，本报告不把它们列为通过项。
- 真实链只读：见第 3 节的时点记录；**没有发送任何真实交易**。

## 3. 真实链 / 官网只读记录（2026-12-19 时点）

> 以下是只读时点快照，不是实时状态，也不是测试通过计数。只读核对不能替代真实 live 入场验证。

### 3.1 V9

- 线上 `/dapp/game` 的 bundle 为 `/assets/index-D2JFErV4.js`，sha256 `ccf9d549df3741c2007b41277f8bbda482748429b53a8f515d1b4e538efbba23`（采集时点；本报告依据交付任务/lead 的只读核对记录，后续官网更新会变）。
- 地址：V9 队列 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`、entryVerifier `0x1f8D57Ed0887db9f34a82666A97F1Cf950e38942`、风控 `0x360a717f016c6e4D0D2C13B2B0E7F012e9Eb4deb`、USDT `0x55d398326f99059fF775485246999027B3197955`。
- 只读 `eth_call` 快照（某个只读回归时刻）：`roomCount=3`；room0 门票 10U、`todayRounds=40/40`、`currentRound=839`、`expectedRound=840`、`circuitTripped=false`；room1/2 停用。**这是时点快照**；当时 room0 当日额度已满，不能据此认为真实入场会成功。
- 未执行：真实许可 POST、真实 `enterQueueWithPermit` 交易。

### 3.2 FStar（官方已上线）

- 官方门户 `https://fatris.fans/fstar/`；文档代理在 2026-12-19 实际 GET `/fstar/portal-live.json` 返回 `{"live": true, "launchedAt": "2026-12-16T23:11:11+08:00"}`（与 lead 提供一致）。
- 门户 bundle `/fstar/assets/index-B80kZMwM.js`：文档代理 2026-12-19 实际 GET 并计算 **大小 1,113,381 字节、sha256 `6b4aaf0cfdb4ca987aeb00c9535fdadd10349d6538fc2eda67c9a00a951bd2ef`**（时点值，之后会变）。
- 官方 bundle 提取的地址（lead 只读核对，2026-12-19）：FStar lotteryQueue `0x2DC7D8b407Da7d54433B0B81E628c5f769D700D1`；FStar token `0x18Be8c701892391CBEefaf5eC42f9a0a2126Fc71`；FTS `0xe27023ef180541ce8dce4f507c7914b1f59fd96c`；FTS/FStar pair `0x15aec9d0803be8205585B072E2cE5026730753D8`；entryVerifier `0x3A73A2e9c9aBa9579F49e3B1D600Ed4a2bffbE40`；riskControl `0x464Fd584B5adfCf8D6B65bAA23A4e54DFd98c090`；miningVault `0x1690449c616d6cB66dbcA558553551d020572A4b`；positionVault `0x747988547359E82e1D4F4c1800625f52F1bFa999`；dividendVault `0x238e919685Bc206B1347cc0b51F995FD3FF20BF8`；deploy block `139259173`；RPC 代理 `/api/fstar-rpc`；stats `/api/fstar-stats`。
- 官方前端声明的房间：0 微光启星厅 3 FTS、1 星辉初耀厅 10 FTS、2 流星聚能厅 30 FTS（各 100 席 / 2 名赢家，每天 09:30 / 15:30 / 20:30 分波次）；3/4/5 为暂未开放的高阶房（50/100/300 FTS）。
- **FStar 链上只读快照（2026-12-19 约 20:57，BSC block 约 140261504；时点数据，会变化）**：`risk.circuitTripped=false`；FStar token symbol `FStar` decimals 18；FTS symbol `FTS` decimals 18。room0：ticket 3 FTS、maxCapacity 100、winners 2、enabled=true、dailyLimit 100、todayRounds 100、roundsRemainingToday 0、expectedRound 200；room1：10 FTS、daily 60/60、remaining 0、expectedRound 120；room2：30 FTS、daily 30/30、remaining 0、expectedRound 60；room3–5：enabled=false、expectedRound 0（50/100/300 FTS）。**该时点三个开放房今日场次均已跑满**，所以本时点不发交易；FStar 新轮次需等次日 / 官方开放。`getRoundInfo(expectedRound)` 在尚未开轮 / 今日已满时可能 revert，脚本拿不到本轮数据时只跳过，不视为链故障。
- 未执行：真实 FStar 许可 POST、真实 FStar `enterQueueWithPermit` 交易，以及 FStar 的领奖 / 矿机 / 分红 / 推荐流程。

### 3.3 已知不能由只读核对证明的事

- 真实生产许可接口的请求/响应行为（含验证码触发阈值、限流、错误文案）。
- 真实 live 入场是否会成功（轮次竞争、名额、余额、gas、许可过期、风控等都会影响）。
- 真实 TokenPocket 行为、真实 Termux 设备、真实 Chrome for Testing 下载、真实官网页面上的扩展加载与页面桥、真实验证码图片与 OCR 准确率。

## 4. 文档与配置静态校验（文档代理实际执行，可作为交付证据）

- `config.example.json` 可被 JSON 解析；与 v1.8.6 原 `config.example.json` 对比：**原 45 个字段全部保留、无缺失**；新增 24 个字段（列表与值见该文件）。
- 新增字段覆盖：`BROWSER_AUTO / BROWSER_AUTO_INSTALL / BROWSER_HEADLESS / BROWSER_PATH / BROWSER_PROXY / BROWSER_ENV_VARY / BROWSER_STAGGER_MS / EXTENSION_MODE / EXTENSION_DIR / CAPTCHA_MODE / CAPTCHA_MAX_ATTEMPTS / CAPTCHA_PAUSE_MS / CAPTCHA_COMMAND / FSTAR_ENABLED / FSTAR_ROOMS / FSTAR_DAILY_ENTRY_LIMIT / FSTAR_QUEUE_ADDR / FSTAR_API_BASE / FSTAR_FTS_ADDR / FSTAR_RISK_CONTROL_ADDR / PERMIT_API_BASE / RISK_CONTROL_ADDR / CAPTCHA_BACKOFF_MS / CAPTCHA_EXTERNAL_URL`。
- FStar 门户 `/fstar/portal-live.json` 与 `/fstar/assets/index-B80kZMwM.js` 的实际 GET 复核（结果见 3.2）。
- 旧的 `CHILD_*` 预留键已从 config 示例与 README 中移除（由 `FSTAR_*` 取代）。
- 文档链接与章节结构经人工检查；所有「未验证」项已同步到 [UNVERIFIED.md](UNVERIFIED.md)。

> 以上文档校验只是文档/配置层的事实，不等于 V9/FStar 代码测试结果。

## 5. 跳过、未运行与解释

- **未发送真实入场交易**（V9 与 FStar 都没有）；不把只读回归 / mock 测试写成 live 通过。
- **未调用真实许可 POST**；相关测试（若有）只对本地 mock/替身。
- **未在真实 Termux 设备上执行**；本次最终验证只覆盖 Windows 本机，不含真实 Android 设备。
- **未安装 / 未采集真实 TokenPocket**；没有真实 TP 端到端签名对照。
- **未取得真实图形验证码**；`local-command` / `external` 只经测试替身；OCR 准确率未知。
- **未从真实网络完成 Chrome for Testing 下载 / 真实扩展页面加载**；本次验证了安装器逻辑、受管浏览器启动（扩展关闭档）、扩展构建与固定 ID 校验，但不等同于真实网络下载或真实浏览器加载扩展。
- **旧 V8 模块（领奖 / 退票 / 组矿机 / FTS 买卖 / 灵活资金等）未在 V9 上验证**；旧测试通过不代表 V9 兼容。
- 浏览器/扩展集成测试若本机缺少对应浏览器可能会跳过；任何跳过都必须如实注明，不得写成通过。

## 6. 回填状态与后续复核

- **已回填（lead，2026-12-19 约 21:37）**：`run-all` 20/20 PASS、`v9-engine.test.mjs` 6/6 PASS（0 skipped）、`build-v9.mjs` / `build.py` 成功、最终 dist SHA256 10/10 匹配（文档代理 21:39:45 复核）、`build-extension --verify` OK、扩展自身测试 37/37（ext-migrate 报告）、语法检查均通过。
- **未运行 / 未验证**：`test/sim/*`、`test/real/bench.js` / `stress-real.js`、真实 live 入场、真实许可 POST、真实 Termux、真实 TokenPocket、真实 Chrome for Testing 下载、真实浏览器加载扩展、真实验证码 / OCR；详见第 5 节与 [UNVERIFIED.md](UNVERIFIED.md)。
- **复核建议**：若维护者在交付后再次修改代码或重建 `dist/`，重新运行 `node build/build-v9.mjs`（若改了 `src/v9/**`）、`python build/build.py`、`node test/run-all.js`、`node build/build-extension.mjs --verify` 并更新本报告中的数字与 SHA。
