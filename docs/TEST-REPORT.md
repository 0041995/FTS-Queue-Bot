# 测试报告 v1.10.0

日期：2026-12-20（Asia/Shanghai）。目标版本：v1.10.0（基于 v1.9.0，原仓库原地修复版）。环境：Windows 11 开发机，Node v25.2.1，Git Bash / PowerShell 5.1 可用，Python 3。**v1.9.0 的测试报告（20/20、旧模拟链未运行等）已被本报告取代；本报告所有结果均为 2026-12-20 在本机最终构建上实际执行所得。**

> 原则：所有自动测试都不发送真实链上交易；真实链只做只读 `eth_call`。本轮额外对真实生产许可接口做了一次性随机钱包的登录/许可 POST（**链下、非上链**），并用真实受管浏览器打开真实官网页面取得许可；仍未发送任何真实入场交易。没有执行/没有验证的事项列在第 5 节，不写成通过。

## 1. 最终命令与结果

| 命令 | 最终结果 | 说明 |
|---|---|---|
| `node build/build-v9.mjs` | **成功**：`src/v9.js` 140,769 B（esbuild 0.25.x，CJS，external ethers/ws，fflate 已打包） | 由 `src/v9/**` 重新生成（含版本回落 1.10.0、扩展目录优先 `dist/extension` 等改动） |
| `node build/build-extension.mjs` | **成功**：v1.10.0，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；zip 38,087 B、sha256 `307597be12252d438f4cd3a3bd6646a4ae1e2b5da0e6e12fcbd9391e74b512a5`；crx 38,680 B、sha256 `6bbce6a952c4462fe1d016b2c674e09ec233236581f67d3cb96a0ea068c84bd0`；crx_id `d6f119b5fd7406f80d8e4e70157674b3` | 自校验通过（CRX3 签名、crx_id、ZIP 清单版本/key、文件集、ID 锁定、无私钥材料）；旧 `autofts-extension-1.9.0.*` 已从 `dist/` 删除 |
| `python build/build.py` | **成功**：`autofts.sh` 489638 B（sha256 `6e848b1b6568b2935f7e4de0065dc67258d4879997c6c1ec7d9cafd00edb6dc8`）、`autofts.ps1` 514034 B（sha256 `307dd9d50d0b4bdb8ab074de1f63a911c9966d5a2686043c5524642230b14918`）、`update.sh` 2,946 B（`f22bfbac…c61`）、`update.ps1` 3,468 B（`855507da…207`）、`update.js` 10,953 B（`79e5ed04bdfd4c53daa591f99e90bb23d481ee464625fa33ba26a555914f714e`）、`SHA256SUMS.txt` 832 B（10 条） | 扩展附件：crx、zip、`extension-id.txt`（`928f8f6b…495`）、`extension-id.json`（`b9ee892e…977`）、`extension-public-key.pem`（`cae74ee4…032`） |
| `cd dist && sha256sum -c SHA256SUMS.txt` | **10/10 OK** | 与上表哈希逐项一致 |
| `node build/build-extension.mjs --verify` | **OK**：v1.10.0、固定 ID、zip/crx 哈希同上 | 不需要签名私钥 |
| `bash -n dist/autofts.sh`；`node --check src/core.js src/v9.js src/probe.js src/update.js dist/update.js`；PowerShell 5.1 Parser（`dist/autofts.ps1`） | **全部通过**（bash/node exit 0；PS Parser errors=0） | 语法检查不等同于功能测试；CI 在 `ubuntu-latest` 的 pwsh 上再跑一次 Parser 校验 |
| `node test/run-all.js` | **21/21 项全部 PASS**（exit 0；旧 19 项 + `v9-engine.test.mjs` + **新增 `v9-sim-e2e.js`**） | 约 3 分钟；其中 `v9-sim-e2e.js` 约 50 秒 |
| `node test/v9-sim-e2e.js` | **8/8 场景通过（47 秒）**：S23 15 项、S24 4 项、S25 6 项、S26 6 项、S27 16 项、S28 6 项、S29 10 项、S30 6 项 | 本地 mock 链 + 本地 mock 许可 API，不联网、不发真实交易 |
| `node test/sim/scenarios.js` | **30 个场景（S1–S30）全部通过：167 项通过 / 0 失败，用时 183 秒** | 旧 S1–S22 适配 V9 + 新 S23–S30；< 5 分钟门禁 |
| `node test/sim/modes.js` | **9 个模式（M1–M9）全部通过：39 项通过 / 0 失败，用时 57 秒** | M3 实测 `--install` 安装 ethers 6.15.0；M4 `--probe` 在 V9 mock 上 `roomCount=3`；M6 dry-run 走许可；M7 `--run` 经 V9 许可链入场；M8 `--update`；M9 崩溃自愈 |
| `node --test test/v9-engine.test.mjs` | **6 tests / 6 pass / 0 fail / 0 skipped**（6.7 秒；含真实系统受管浏览器同进程完成 V9+FStar 页面上下文许可 4.2 秒） | 本地 mock 服务 |
| `node --test extension/test/*.test.mjs` | **37 tests / 37 pass / 0 fail**（0.2 秒） | 扩展 protocol / background / manifest |
| `node test/alignment-fatris.js` | **92 项全部通过**（含新增 V9 4 参数编码 / FStar 3 参数 selector / 源码实参个数断言） | 源码/配置级断言 + ethers 本地编码 |
| `node test/update-vercmp.js` | **全部通过**（新增更新器私有仓库回退断言：Bearer 鉴权、browser_download_url → API asset 端点回退、错误码） | 纯源码/纯函数断言 |
| 真实升级测试（私有仓库 Release） | **通过**：v1.10.0 的 `update.js --apply --current=1.9.0` 从真实 Release v1.10.0 下载 `autofts.sh`（489,638 B）与 `autofts.ps1`（514,034 B）→ `UPDATED 1.10.0`，SHA256SUMS 与 GitHub digest 校验通过、落盘哈希与 `dist/` 一致；v1.10.0 外壳 `bash autofts.sh --update` → `UP_TO_DATE 1.10.0`（exit 0）；旧 v1.9.0 脚本内嵌旧更新器 → `ERROR_DOWNLOAD 404`（已修复，旧脚本需手动覆盖一次） | 需要 `FTS_UPDATE_TOKEN`；证据目录 `research-now/upgrade-test/`（工作区外） |
| `node test/release-consistency.js` | **全部通过**（VERSION 1.10.0、README 当前版本、RELEASE_NOTES 标题、10 个 dist 产物与 SHA256SUMS 一致、工作流引用 `v9-sim-e2e.js`） | 需先执行 `python build/build.py` |

## 2. 本轮修复与对应证据

### 2.1 V9 `enterQueueWithPermit` 4 参数 ABI（v1.9.0 真实 V9 入场发不出去）

- **v1.9.0 缺陷**：`src/core.js` 的 `QUEUE_ABI` 写成 FStar 的 3 参数签名 `enterQueueWithPermit(uint8 room, (…) permit, bytes signature)`；`snipeWithState` 却传 4 个实参 `[room, inst.referrer, permitTuple, signature]`。ethers v6 在 `estimateGas` 编码阶段抛 `too many arguments`，被 `sendTx` 的 catch 记成“预检失败(不会上链)”，**真实 V9 入场永远不会上链**。`test/alignment-fatris.js` 当时也把 3 参数 FStar 签名抄进了 V9 期望列表，因此旧测试未拦截。
- **修复**：`QUEUE_ABI` 改为官网 V9 签名 `function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)`（selector `0xb4772649`）；`FSTAR_QUEUE_ABI` 保持 3 参数（selector `0xbc588157`）。
- **证据**：
  - 本地编码：`new Interface(core 的 QUEUE_ABI 文本).encodeFunctionData('enterQueueWithPermit', [0, referrer, {player,room,round,expiry,nonce}, sig])` 成功，前 10 字符 `0xb4772649`；3 参数 Interface 的 selector 为 `0xbc588157`（`alignment-fatris.js` 断言）。
  - 官网 bundle（2026-12-20）：`/assets/index-BPuZa_S7.js`（689,822 B，sha256 `16566f9b19ea2d2f2c5919f5802c77c8c48b0b39ed3349448629370da489f790`）ABI 为 4 参数，调用 `args:[a, we, {player, room, round, expiry, nonce}, signature]`；`/fstar/assets/index-DOLPdBPg.js`（1,113,824 B，sha256 `23afc4f5cfa020fce61f424a74817016cc72d3adfca008a2d8bf46cedd41a54f`）仍为 3 参数 `args:[room, tuple, signature]`。
  - 真实链只读 `eth_call`（未发交易）：向 V9 队列 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E` 发送 4 参数编码的 `enterQueueWithPermit(0, referrer, {player, room:0, round, expiry, nonce}, sig)`，合约返回业务 revert `QueueV9: permit round`（说明 selector/编码被真实合约识别并进入许可校验）；只读探针另测得 `circuitTripped=false`、`roomCount=3`。
  - 模拟链端到端：S1、S23（及 S6–S10、S14、S18、S19、S21、S25–S30）以 4 参数编码实际发送，mock 合约按 `permitDigest` 验签、校验 room/round/player/expiry/一次性 nonce 后入队；S23 还断言同一张许可重放被链上拒绝（`permit used`）。

### 2.2 V9 官方每日场次上限 / 业务终态不重复申请许可 / `--dry-run` / 扩展目录

| 改动 | 测试证据 |
|---|---|
| `v9DailyLimitReached(cfg, nowSec)`：`dailyRoundLimit>0 && todayRoundsDay===floor((nowSec+8*3600)/86400) && todayRounds>=dailyRoundLimit`；进入抢位区间后刷新 `roomConfigs`（≤3 秒） | S25a：当日 100/100 → 日志 `V9 官方每日场次已用完(100/100)`，零交易、零许可 API 请求；S25b：`todayRoundsDay=昨天` → 不误判，入场成功，链上计数重置为 1 |
| `sendTx` 记录 `inst.lastTxFailure`；`PERMANENT_TX_REVERT_RE` 命中 → `business-permanent`；V9/FStar 入场失败时保留本轮 acted 标记 | S24：预置 `joined` 但 count=35 → 许可申请 1 次 → 预检 `already joined` 归为“业务状态” → 日志“本轮不再重试(不重复申请许可)”，推进 3 个区块后 `permits` 仍为 1、零入场交易；S23 验证成功入场后同轮也不再申请许可 |
| `--dry-run`：`estimateGas` 失败（演练未真发前置授权）时仍打印 `[DRY-RUN] 将发送 … V9 许可入场` 并返回成功；仍走真实许可链 | S15：零交易上链、无 `entry-counter.json`、日志出现 `[DRY-RUN] 将发送 [房间0(10U)] V9 许可入场`、本地 mock 许可 API 收到 challenge/session/permit 各 1 次；M6 同 |
| `extensionDirFor()` / `defaultExtensionDir()` 优先 `dist/extension`（带 `key` → 固定 ID），源码 `extension/` 仅兜底 | 真实 CFT 浏览器加载 `dist/extension` → `extension.id=ngpbbjlfpnheagpianioeohabfhgheld`、`loaded=true`、`degraded=false`（第 4.4 节） |
| `src/v9/util.mjs` `VERSION='2.0.0'` → `1.10.0`；`entry.mjs` 版本回落 `1.10.0` | `release-consistency.js` 版本一致性；`getStatus().version === "1.10.0"`（真实浏览器探针 STATUS 输出） |
| 向导 `[18]` Termux 文案修正（不再写“强制关闭浏览器”） | 模板与 `dist/autofts.sh` / `.ps1` 重新生成；`release-consistency.js` |
| `src/update.js`：`Authorization: token` → `Bearer`；下载先试 `browser_download_url`，失败回退 API asset 端点（`Accept: application/octet-stream`） | `test/update-vercmp.js` 源码断言；真实私有仓库 Release 升级测试（第 4.6 节） |

## 3. 模拟链端到端（`test/sim/`，本地回环，零联网零真实交易）

### 3.1 模拟链升级（`test/sim/mock-chain.js`）

- **V9 主队列** `ADDR.QUEUE = 0xABD0…Ec4E`：`expectedRound`、`currentRound`、`roundInfo`、`roomConfigs`（9 字段，`todayRoundsDay` 默认取当前 UTC+8 日）、`enterQueueWithPermit(room, referrer, permit, signature)`（`verifyPermit`：player/room/round/expiry/后端签名/未使用；容量、每日上限、风控、`already joined`、referrer≠self、USDT allowance/余额；成功后扣 USDT、入队、`todayRounds++`、标记许可已用）、`enterQueue` 直接 revert `QueueV9: entry permit required`、`referrerOfV2`、`claimRefundAndAirdrop`/`claimRefundOnly`/`claimWin`/`formLP`/`pendingQuotaUsd`。旧 V8 队列保留为 `ADDR.QUEUE_V8`。
- **FStar 队列** `0x2DC7…00D1`：`expectedRound/roundCount`、`roomConfigs`（10 字段）、`getRoundInfo`、`roundsRemainingToday`、`effectiveDailyRoundLimit`、`getUserRoundStatus`、`enterQueueWithPermit(room, permit, signature)`（3 参数、FTS 门票扣款与 allowance、每日上限、容量、风控、一次性许可）、`claim*`。FTS 代币在 `0xe270…f96c`（`ADDR.TOKEN`），与 USDT 共用 ERC20 逻辑。
- **风控合约** `RISK_V9 0x360a…4deb` / `FSTAR_RISK 0x464F…c090`：`circuitTripped()` 由 `world.riskTripped.v9/fstar` 控制；入场函数在熔断时 revert `Risk: circuit tripped`。
- **`MockPermitApi`**（`/api/entry-permit` 与 `/api/fstar-permit`）：`/challenge`（一次性 nonce 消息，V9 `FTS V9.1 许可登录…`、FStar `FStar 入场许可登录…`）、`/session`（`verifyMessage` 验签，挑战一次性 → 重放 401 `CHALLENGE_EXPIRED`；V9 expiresAt 毫秒、FStar 秒）、`/permit`（Bearer 校验，过期/未知 → 401 `SESSION_EXPIRED`；`BAD_ROOM`；无开放轮次 404 `not_found`；可选验证码门：`CAPTCHA_REQUIRED`/`CAPTCHA_FAILED` 带 `details.captchaId/imageDataUrl/prompt`；同轮未用过/未过期返回同一张许可，用过后换新 nonce；许可由 `world.permitSigner` / `fstarPermitSigner` 签名）、`/captcha/refresh`（FStar 必须带 `{room}`，V9 任意 `{}`）。请求统计含 headers/body 供断言最小请求头。
- 场景里引擎一律 `BROWSER_AUTO=false`、`FTS_PERMIT_API_BASE` / `FTS_FSTAR_API_BASE` 指向本地 mock（未启动 mock 的场景指向 `127.0.0.1:1` 拒绝连接），**仿真绝不会误打真实生产接口**。

### 3.2 新增场景（S23–S30，`node test/sim/scenarios.js --v9`；总计 47 秒 / 69 项断言）

| 场景 | 断言数 | 覆盖点 |
|---|---|---|
| S23 V9 许可链端到端 | 15 | challenge→签名→session→permit→4 参数入场；permit 绑定 player/room/round(1)/nonce(0)；referrer 来自 referrerOfV2；许可签名链上校验通过；challenge 请求体仅 `{wallet}`、session `{wallet,signature}`、permit `{room:0}` + Bearer；**最小请求头**（无 Origin/Referer/浏览器 UA、content-type=json、仅 /permit 带 Bearer）；日志不含 `tok_` 与签名；成功后推进 3 块不再申请许可；同一张许可重放 → 链上 `permit used` |
| S24 链上业务终态（已入场） | 4 | 许可申请 1 次后预检命中 `already joined`（业务状态，非故障）；日志“本轮不再重试”；零入场交易；后续 3 块 `permits` 仍 1 |
| S25 官方每日上限 / 跨日 | 6 | 100/100 满额 → 日志、零交易、零许可请求、零授权；`todayRoundsDay=昨天` → 入场成功、链上计数重置为 1、许可请求 1 次 |
| S26 风控 fail-closed | 6 | `circuitTripped=true` → 零交易零许可请求；风控 `eth_call` 失败 → “按熔断处理”且零交易零许可请求；恢复 + 缓存过期后自动入场，全程仅 1 次许可 |
| S27 FStar 子币端到端 | 16 | FStar 队列入场（3 参数、无 referrer）；permit 绑定；FTS 精确授权 3 FTS；FTS 余额 10→7；`fstarJoined` + 许可消费；零 V9 许可请求/零 V9 交易；challenge/session/permit 各 1；permit 体 `{room:0}`；最小请求头；receipt 成功日志；`fstar-entry-counter.json` 落盘 |
| S28 双星互不阻塞 | 6 | FStar FTS 不足 → V9 正常入场、FStar 零交易零许可且日志说明不影响 V9；V9 许可 API 不可达 → 日志 `V9 许可申请失败`、V9 零交易、FStar 仍入场且只走 FStar 通道 |
| S29 验证码人工兜底通过 | 10 | `CAPTCHA_REQUIRED` → 非 TTY 答案文件写入 → 通过并入场；required=1/failed=0/permits=1；同一会话（challenge=1/session=1）；日志“验证码校验通过，许可已签发”；答案 `AB12` 不在日志；答案文件与临时图片已清理；最小请求头 |
| S30 验证码连续错误达上限 | 6 | 两次错误答案 → `验证码在 2 次尝试后仍未通过，实例已暂停`、`验证码暂停约`；未发入场交易；required=1/failed=2/refresh=1/permits=0；challenge=1/session=1；答案 `ZZZZ` 不在日志；推进 3 块不再请求许可 API |

### 3.3 旧场景 S1–S22 适配结果

- 入场类场景（S6/S7/S8/S9/S10/S14/S18/S19/S21）改为断言 V9 `enterQueueWithPermit` 上链；S14 另断言 6 个账号 6 份许可互不相同（`permits=6`）；S15 断言 dry-run 的 V9 演练行与许可链调用；S16 断言新 selftest 文案与 `V9 expectedRound=1`；S17 满员/无轮次/块风暴不变；S1 增加推荐人/许可绑定/四层请求计数断言。
- 旧 V8 模块相关场景（S2 中奖 claimWin、S3 超时 claimRefundOnly、S4/S5/S22 领取终态/瞬态、S11 矿机领取、S12 老队列组机 100U、S13 FTS 买卖闸门、S20 全节点黑洞 exit 22）全部保留并在 V9 mock 上通过；**这些只证明脚本逻辑与 mock 行为一致，不代表真实 V9 合约语义已被验证**（见 UNVERIFIED #28/#29）。

### 3.4 发行脚本模式（`test/sim/modes.js`，39 项 / 57 秒）

M1 `--help`（10 项）、M2 `--init` 非交互拒绝（2）、M3 `--install` 真实安装 ethers 6.15.0（2）、M4 `--probe` 网页探测 + 链上探针（8，含 `roomCount=3`、资金字段冻结）、M5 `--selftest`（4）、M6 `--dry-run` + SIGINT（3）、M7 `--run` V9 许可入场 + SIGINT（4）、M8 `--update`（3）、M9 崩溃自愈（3）。M7 的“SIGINT 打印正在退出”断言在 win32 上仅验证退出码（Win32 无 POSIX 信号，Node 无法向 bash 投递可捕获的 SIGINT）；Linux/macOS 上仍要求该日志。

## 4. 真实环境验证记录（2026-12-20，直接执行）

> 以下为时点记录（Asia/Shanghai，2026-12-20 约 08:50–10:20）。均**未发送真实链上交易**；许可 POST 使用一次性随机钱包（无私钥留存、无资金、不上链）。

### 4.1 真实生产许可 POST（V9 `/api/entry-permit` 与 FStar `/api/fstar-permit`）

| 请求 | V9 结果 | FStar 结果 |
|---|---|---|
| `POST /challenge {wallet}` | 200 `{wallet, message:"FTS V9.1 许可登录\n钱包：0x…\nNonce：…\n只验证钱包登录，不授权代币、不发起交易。", expiresAt:<ms>}` | 200 `{wallet, message:"FStar 入场许可登录…", expiresAt:<ms>}` |
| `POST /session {wallet, signature}`（本地 EIP-191 `personal_sign`） | 200 `{token, expiresAt:<ms, now+24h>}` | 200 `{token, expiresAt}` |
| 重放同一 `{wallet, signature}` | 401 `{error:"CHALLENGE_EXPIRED", message:"登录挑战已过期"}` | 同 |
| `POST /permit {room:0}` + 正确 Bearer | 200 `{permit:{player, room:0, round:"912"→"940", expiry:"<now+~2min>", nonce:"0"}, signature:"0x…", signer:"0x86De…"}`；未过期重复调用返回同一张许可 | 200 `{permit:{player, room:0, round:"200"→"240", expiry, nonce:"0"}, signature, signer:"0x70F2…"}` |
| `POST /permit {room:0}` + 坏 token | 401 `{error:"SESSION_EXPIRED", message:"登录已过期，请重新连接钱包"}` | 同 |
| `POST /permit {room:999}` + 正确 Bearer | 400 `{error:"BAD_ROOM", message:"房间无效"}` | 同 |

说明：真实 `/permit` 返回的 `round` 与当时链上 `expectedRound(0)` 一致（V9 912→940；FStar 200→240），`expiry` 约 2 分钟后过期，`nonce` 从 0 开始。**本次真实 POST 没有触发 `CAPTCHA_REQUIRED`**；`/captcha/refresh` 的真实生产响应未取样。

### 4.2 真实链只读（BSC，`bsc-rpc.publicnode.com` 等，未发交易）

- block 约 140358337（约 09:07 CST）及之后多次复核：
  - V9：`circuitTripped=false`；`roomCount=3`；room0 `ticketPrice=10e18`、`maxCapacity=100`、`dailyRoundLimit=40`、`todayRounds=16`、`todayRoundsDay=20807`（=当日 UTC+8 日号）、`expectedRound=915→931→940`、`roundInfo(expectedRound).state=0`、人数 67→79 递增；room1/2 `enabled=false`、`expectedRound=0`。
  - FStar：`circuitTripped=false`；room0 `ticketFts=3e18`、`maxCapacity=100`、`dailyLimit=100`、`todayRounds=100`、`remaining=0`（当日已满）、`expectedRound=200→240`；room1 `10 FTS / 60/60 / remaining 0`；room2 `30 FTS / 30/30 / remaining 0`；room3–5 `enabled=false`、`expectedRound=0`。FTS `symbol()=FTS`、`decimals()=18`。
  - ABI：4 参数编码 `eth_call` → `QueueV9: permit round`；3 参数 selector → `missing revert data`（第 2.1 节）。
- **均为时点快照，会变化**；不是实时状态，也不代表真实入场会成功。

### 4.3 真实 Chrome for Testing 下载 / 解压 / 启动

- 通过脚本安装器 `ensureManagedBrowser`（`src/v9/browser/installer.mjs`）：从 `https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json` 取 Stable `159.0.8154.112`（win64），下载 `chrome-win64.zip` 208.3 MB（约 16.4 秒）到 `browser-cache/159.0.8154.112/win64/`，解压得 `chrome-win64/chrome.exe`，写入 `browser-cache/current.json`；随后以无头模式启动并连接 CDP 成功。证据目录：工作区外 `research-now/cft-scratch/`（未入库）。

### 4.4 真实受管浏览器 + 真实官网页面 + 扩展（`dist/extension`）

- 使用重新构建的 `src/v9.js`（v1.10.0）与 `dist/extension`（固定 ID），`BROWSER_PATH` 指向上面下载的 CFT，`BROWSER_HEADLESS=true`、`BROWSER_ENV_VARY=true`、`EXTENSION_MODE=auto`、`CAPTCHA_MODE=disabled`、`BROWSER_AUTO_INSTALL=false`：
  - 启动日志：`受管浏览器来源: configured；扩展可用`→`浏览器扩展已加载`→`扩展加载结果: 已加载 ngpbbjlfpnheagpianioeohabfhgheld`。
  - V9：打开真实 `https://fatris.fans/dapp/game`，页面上下文 `permit_challenge → permit_session → permit_issued`，取得许可 `{"player":"0x5e08…9761","room":0,"round":"940","expiry":"…","nonce":"0"}`，累计约 7.1 秒；环境画像 `ru-RU/Europe/Moscow`、`1536×738`（`windows-mid-ru-RU-0`）。
  - FStar：同一浏览器进程打开真实 `https://fatris.fans/fstar/`，取得许可 `{"player":"0x5e08…9761","room":0,"round":"240","expiry":"…","nonce":"0"}`，累计约 11.3 秒。
  - `V9.getStatus()`：`version:"1.10.0"`、`browserReady:true`、`extension:{mode:"auto",requested:true,loaded:true,id:"ngpbbjlfpnheagpianioeohabfhgheld",degraded:false}`、两个账号 `page:true, transport:"page"`、`lastError:null`。
- 说明：随机钱包没有资金、没有上链；真实链只读 `expectedRound` 与许可 `round` 一致。旧一轮（v1.9.0 `src/v9.js`）在相同环境下曾用源码 `extension/` 目录加载得到路径派生 ID `admccjkmockfdflocggjgfgdacdodkdf`——v1.10.0 已改为优先 `dist/extension` 得到固定 ID。

### 4.5 真实升级测试（私有仓库 Release，2026-12-20）

- **发现的缺陷**：旧更新器（v1.7.1 起）下载 Release 资产使用 `browser_download_url`（`https://github.com/0041995/FTS-Queue-Bot/releases/download/v1.10.0/autofts.sh`）。实测本仓库为私有仓库时，该 URL 无论是否携带 `Authorization: token/Bearer` 都返回 **404**（`ERROR_DOWNLOAD 404`）；而 API asset 端点（`https://api.github.com/repos/…/releases/assets/<id>` + `Accept: application/octet-stream` + `Authorization: Bearer <token>`）返回 302 到签名 CDN URL 并成功下载（200）。
- **修复**（`src/update.js`）：鉴权头改为 `Bearer`；下载先试 `browser_download_url`（公开仓库仍走 CDN 直链），失败自动回退 API asset 端点；仍保留 SHA256SUMS 精确行匹配与 GitHub API `digest` 双重校验。
- **实测结果**：
  - 用 v1.10.0 的 `update.js` 在临时目录执行 `node update.js --apply --current=1.9.0 --asset=autofts.sh`（`FTS_UPDATE_TOKEN` 为任务提供的 token）：`NEWER 1.10.0` → `下载 autofts.sh ...` → `UPDATED 1.10.0 autofts.sh`；落盘 `autofts.sh` 大小 489,638 B、sha256 `6e848b1b…6dc8`，与 `dist/autofts.sh` 一致。
  - 同样对 `--asset=autofts.ps1`：`UPDATED 1.10.0 autofts.ps1`；落盘 514,034 B、sha256 `307dd9d5…4918`，与 `dist/autofts.ps1` 一致。
  - 覆盖为 v1.10.0 脚本后执行外壳 `bash autofts.sh --update`：更新器重写、`UP_TO_DATE 1.10.0`、exit 0（不下载不覆盖）。
  - 旧 v1.9.0 脚本（`git show HEAD~1:dist/autofts.sh`，sha256 `7df74246…`）在 `--update` 时因内嵌旧更新器输出 `ERROR_DOWNLOAD 404`、未替换文件 → 已在 MIGRATION/README/RELEASE_NOTES 注明：从 ≤ v1.9.0 升级到 v1.10.0 需**手动下载 Release 脚本覆盖一次**，之后 `--update` 可用。
- 另有 `test/v9-sim-e2e.js` / `test/sim/modes.js` 的 M8 模式在本机（公开网络可达时）验证 `--update` 遇到“当前版本不低于线上”时输出 `UP_TO_DATE`。

### 4.6 真实测试脚本留存（工作区外 `research-now/`，不随仓库/Release 分发）

`probe-permit.cjs`（生产许可 POST 探针）、`probe-chain.cjs`（链上只读/selector）、`cft-download-test.cjs`（Chrome for Testing 下载/解压/启动）、`real-browser-probe.cjs`（受管浏览器 + 真实页面 + 扩展）、`upgrade-test/`（真实私有仓库 Release 升级测试），以及对应日志。它们只是验证用一次性脚本，不属于产品代码。

## 5. 未运行 / 未验证 / 跳过

- **真实链上 live 入场交易（V9 / FStar）未执行**：交付环境没有可用的资金钱包，且自动测试不发真实交易。真实 `enterQueueWithPermit` 成交、扣款、退款、开奖等待链上状态变化未验证。
- **真实生产 `/captcha/refresh` 未取样；真实 `CAPTCHA_REQUIRED` / `CAPTCHA_FAILED` 未触发**：验证码策略仅在本地 mock 与官方 bundle 层面验证（S29/S30、`v9-engine.test.mjs`）；真实图片/OCR 准确率未知。
- **真实 Termux 设备未运行**：`pkg install -y chromium`、无头 Chromium/CDP、Termux 强制禁用扩展路径只在代码/单元层面覆盖。
- **旧脚本（≤ v1.9.0）无法用自身 `--update` 自动升级到 v1.10.0**：旧更新器在私有仓库 Release 上下载资产返回 404（本轮已在新更新器修复并实测）；旧脚本需手动下载 v1.10.0 脚本覆盖一次，公开仓库不受影响。
- **真实 TokenPocket 原生**未采集；本地 EIP-191 签名已被真实 `/session` 接受，但不等于 TP 行为。
- **Linux x64 的真实 Chrome for Testing 下载**未在本次网络复测（仅 win64 真实下载；linux64 同源逻辑由单元测试与 CI 覆盖）；品牌 Chrome 137+ 的 `--load-extension` 行为未测。
- **Windows PowerShell 运行时行为**（`autofts.ps1` 的 `--probe` / `--run` 等）本次未实测：本机只对生成的 `dist/autofts.ps1` 做了 PowerShell 5.1 Parser 语法校验（errors=0）；功能测试（M1–M9）走的是 `dist/autofts.sh`（Git Bash）。
- **旧 V8 模块（领奖 / 退票 / 组矿机 / 矿机领取 / FTS 买卖 / 灵活资金决策）未在 V9 真实链上验证**；模拟链通过只说明脚本逻辑与 mock 一致。
- **`test/real/bench.js` / `test/real/stress-real.js`** 为 v1.8.6 时期的 V8 基准/压测脚本，本次未运行、不作为 v1.10.0 证据。
- 未做 `npm audit` / SBOM。

## 6. 复核建议

若修改代码后重建：`node build/build-v9.mjs`（改了 `src/v9/**` 时）→ `node build/build-extension.mjs`（改了 `extension/**` 或版本号时，需要本地签名私钥 `build/extension-key.pem`）→ `python build/build.py` → `node build/build-extension.mjs --verify` → `node test/run-all.js`（21 项，含 ~50 秒的 V9/FStar 模拟链门禁）→ `cd dist && sha256sum -c SHA256SUMS.txt`，并更新本报告中的哈希与数字。
