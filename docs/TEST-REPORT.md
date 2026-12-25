# 测试报告 v1.12.0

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
