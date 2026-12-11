# FTS Queue Bot · Fatris 自动排队助手

> 🎮 **游戏地址：[https://fatris.fans/dapp/game](https://fatris.fans/dapp/game)**
>
> 帮你自动排队、自动领退款和 FTS 空投、自动处理中奖额度的本地小工具。
> 不托管资金、不抽成、不联网上传私钥。
>
> **当前版本：v1.8.6**（对照 fatris.fans 线上合约全面校准：补回缺失的 `referrerOfV2` ABI、内置已核验的市场合约地址、节点池按真实链基准测试重排为 15 个、修复多节点闸门与实际请求不一致，详见 [RELEASE_NOTES.md](RELEASE_NOTES.md)）

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Latest Release](https://img.shields.io/github/v/release/0041995/FTS-Queue-Bot)](https://github.com/0041995/FTS-Queue-Bot/releases/latest)

---

## 📢 V9 进展公告（2026-12-11 更新）

V9 已从「前端代码出现」推进到**链上实际部署**：9 个 V9 相关合约地址全部公布并验证部署（新增入场许可 ENTRY_VERIFIER、风控熔断 RISK_CONTROL、旧资产护栏 LEGACY_GUARD、奖励抵扣登记表 REWARD_OFFSET_REGISTRY 四个新成员）。**V9 队列已开跑**（10U 房已进行约 99 轮，50U/100U 房尚未开轮）。三大玩法不变：中奖额度集市、独立矿机仓位（领取/撤出/赠与）、V8→V9 分批迁移。

两个值得注意的官网变化：

- **官网主队列键 `VITE_P2_QUEUE` 已改指 V9 队列**，V8 队列移至新键 `VITE_P2_LEGACY_QUEUE_V8`（V8 仍在正常运行，room0 约 2659 轮）。脚本默认继续对准 V8 队列不受影响；但**若你手动开启过 `WEB_AUTO_SYNC` + `WEB_SYNC_ALLOW_FUNDS_KEYS`，网页同步会把 QUEUE_ADDR 改写为 V9 队列地址**——脚本当前版本对 V9 新玩法（额度集市 / 独立仓位 / 迁移 / 入场许可 / 熔断）尚无调用覆盖，请勿开启该组合，保持默认即可。
- V9 页面出现 **FStar / FTS STAR 子生态入口**（即社区传的"子币"方向）：前端已预留但入口关闭、**合约未配置、地址未公布**，暂无任何可操作内容；公开网络上出现的同名 FSTAR 均为无关项目，谨防混淆。

对脚本的影响：脚本队列 ABI 的 13 个函数有 11 个在 V9 队列上签名原样保留（入场/领取/推荐人识别兼容），但 V9 新玩法零覆盖——**当前版本请继续按 V8 使用**。V9 全量适配（额度集市监控、独立仓位自动领取/撤仓、迁移协助、熔断与入场许可处理）将在下个版本实现。

另有一条链上事实提醒：**推荐人关系在首次入场时绑定，链上无解绑/变更接口，永久不可变**（官网文案同样声明「链上绑定不可变」）。添加账号时请确认推荐人地址正确。

- V9 合约地址、字节码选择器审计、FStar 观察记录已更新到独立档案仓库：[FTS-V9-Contracts](https://github.com/0041995/FTS-V9-Contracts)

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

1. 到点自动入场（按你设的房间和人数区间）
2. 定时把所有能领的退款 / 空投 / 中奖额度领回来
3. 额度够了自动帮你组矿机（可选）

**它不干的事：**不提高中奖率、不预测开奖、不保证赚钱。

---

## 2026-11 改版必读（v1.1.0 起）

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
| 盯时间表、抢席位 | 7×24 守着，出块就判断，人数落在区间才入场 |
| 一轮轮点"领取退款 / 空投" | 每 20 秒扫描一次，能领就领；余额/gas/网络失败的会重试到窗口结束 |
| 中奖后 48 小时内去领额度 | 自动 `claimWin`，不会让奖励过期（可关） |
| 矿机每天释放一点 FTS，要手动点领取 | 每 45 秒查一次，**只要可领就立刻领**，绝不等释放完 |
| 额度够了去组 LP 激活矿机 | 自动查额度、授权、`formLP`（可选，老/新/两者） |
| 多个号来回切钱包 | 一个配置管多个账号，各自独立跑 |
| 某个号 USDT / BNB 差一点就够入场 | 可选"灵活资金决策"：只在报资金不足时，从富余账号匀一点过去（默认关，`--init` 里开） |
| 节点卡了、交易掉了 | 自动换节点、自动重试、自动补 nonce、崩溃自动重启 |

**一句话：它不改变结果，只保证你不漏场、不漏领、不在无效交易上白烧 gas。**

---

## 三步开始

### 第 1 步｜下载

到 [Releases](https://github.com/0041995/FTS-Queue-Bot/releases/latest) 下载最新版：

| 系统 | 文件 |
|---|---|
| Windows | `autofts.ps1` |
| Linux / macOS / Termux | `autofts.sh` |

放进一个**空文件夹**。需要 **Node.js 18+**（Windows 可自行 `winget install OpenJS.NodeJS.LTS`；脚本**不会**替你安装运行时）。

首次运行会固定安装 `ethers@6.15.0` / `ws@8.18.0`（带 `--ignore-scripts --save-exact`，装完校验版本）。脚本不再自动回退到第三方 npm 镜像；如果默认源不通，请自行配置 npm registry 后重试，或手动 `npm install ethers@6.15.0 --ignore-scripts --save-exact`。

### 第 2 步｜配置

```powershell
# Windows
powershell -ExecutionPolicy Bypass -File .\autofts.ps1 --init
```

```bash
# Linux / macOS / Termux
bash autofts.sh --init
```

按提示选房间、人数区间、添加账号（私钥只存在本地 `wallets.json`）。**改设置随时再跑 `--init`**（`--settings` 已合并进来）。

`[7] 添加账号` 会在写入前即时校验「私钥是否对应该地址」，不匹配直接拒绝，不会把错的私钥明文落盘。

### 第 3 步｜先看再跑

```
--probe      先探测网页合约，再链上只读勘探：验证合约地址/函数（不需要私钥，不花钱）
--init       配置向导（房间/人数/延迟/手续费/账号），配完退出；改设置也用它
--selftest   只读体检：节点、合约、余额、授权、交易预演
--dry-run    全流程演练：交易不上链
--run        正式运行
--update     手动一键更新
--install    仅安装/修复依赖(自动切换国内镜像)，装完退出
--help       查看帮助
```

一共 8 个命令。停止运行直接 **Ctrl+C**。第一次请按 `--probe → --init → --selftest → --dry-run → --run` 走一遍。

---

## 自动更新

**默认关闭**（`AUTO_UPDATE: false`）。要用的话在 `--init` → `[10]` 里显式打开，或手改 `config.json`。打开后：

- **启动时立即检测一次**，之后每 20 分钟检查一次（`UPDATE_CHECK_MS` 可调）
- 发现新版先记下来，只在**空闲窗口**下载、校验、原地替换，然后自动重启
- 空闲 = 没有轮次接近满员 / 不在抢位区间 / 没有交易在途 / 不在结算开轮中
- 连续等不到空闲窗口超过 2 小时也**只提示你手动 `--update`，不会强制打断抢单**
- 失败重试间隔 `UPDATE_RETRY_MS`（默认 60 秒）；遇到 GitHub API 限流会退避 15 分钟，不会每 10 秒刷一次 API

**公开仓库不需要 token**。只有私有仓库才需要 GitHub 只读 token（`--init` → `[10]`，或环境变量 `FTS_UPDATE_TOKEN`）：

```json
{
  "AUTO_UPDATE": true,
  "UPDATE_REPO": "0041995/FTS-Queue-Bot",
  "UPDATE_TOKEN": "ghp_你的只读token"
}
```

⚠️ `UPDATE_TOKEN` 是**明文写进 `config.json`** 的，请自行收紧文件权限、不要提交到 Git 或发聊天工具。「下载来的脚本本身不带 token」只说明发行文件，不等于配置文件里没有。

> 更新只替换 `autofts.sh` / `autofts.ps1` 本身，`wallets.json`、`config.json`、`logs/` 都不会动；下载失败或校验不通过时**不会覆盖**，旧版继续可用。

> Windows 用户请用 `autofts.ps1`：它会自动收紧钱包文件权限；Git Bash 里跑 `.sh` 版没有这层保护。

**校验链的边界（请看清）**：`SHA256SUMS.txt` 与脚本来自**同一个 GitHub Release**，没有离线签名或固定公钥作为独立信任根。v1.7.1 增加了用 Release API 的 `digest` 对脚本本体和校验和文件做交叉校验，但能发布 Release 的人理论上仍可同时替换两者。最稳妥的做法是自己 `python3 build/build.py` 重建后 `sha256sum -c SHA256SUMS.txt` 比对，或干脆保持 `AUTO_UPDATE: false` 手动更新。

---

## 网页合约同步

游戏前端把合约地址写在 `VITE_P2_*` 映射里。本工具可以从网页探测，但 v1.7.1 起**默认只用 `config.json` 里你自己核对过的固定地址**：

| 设置 | 默认 | 说明 |
|---|---|---|
| `WEB_AUTO_SYNC` | `false` | 是否在启动后台自动探测并写回。默认关 |
| `WEB_SYNC_ALLOW_FUNDS_KEYS` | `false` | 是否允许改写资金相关字段（`QUEUE_ADDR` / `USDT_ADDR` / `MINER_QUEUE_ADDR` / `MARKET_ADDR`）。默认冻结 |

`--probe` 开头的网页探测会打印每个地址、每个被拒绝字段及原因。安全规则：

1. 链上校验必须**显式通过**；RPC 不可用 / 节点报错 / `getCode` 为空，**一个地址都不写回**
2. 只有 `VITE_*` 字面量映射命中、且字段在白名单里才可能写回
3. ABI 函数特征识别只作为**提示**，绝不用于写回（它是极宽松的文本启发式，容易认错地址）
4. 资金相关字段默认冻结，需显式 `WEB_SYNC_ALLOW_FUNDS_KEYS: true`

> 旧版在 RPC 掉线时会把网页上任意地址无条件写进 `config.json`，下一次启动就把它当成 USDT `approve` 的 spender —— 这是 v1.7.1 重点堵住的链路。

**扫描范围是「有上限的抽样」，不是全站全量**：完整扫描最多 15 个页面 / 40 个 JS、chunk 只递归 2 轮；启动时若开启自动同步，走轻量扫描最多 8 个 JS。页面链接来自 HTML 的 `<a href>`，SPA 路由按白名单前缀提取，VITE 映射只认字面量正则；压缩后变成变量引用或 `import.meta.env` 就抓不到。`FTS_ADDR` / `PAIR_ADDR` 是 v1.7.0 里两个永远没人读的死键，v1.7.1 已移除（现货价本来就从市场合约的 `fts()` / `pair()` / `usdt()` 读取）。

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
| **授权额度** | 按场数 1 | 每轮检查授权、不足自动补。可选"按场数"（票价×场数）或"按 U 数"（固定金额）。**按场数模式最多 3 场、按 U 数模式最多 100 U；填 0 已废弃，按 1 场处理** |

---

## 矿机到底怎么来的（玩家版）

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
- ❗ **每轮入场都要真实支付 USDT + BNB gas**，会花钱，请只用亏得起的资金
- ❗ **不保证盈利**：退款比例、空投数量、矿机规则都由项目方合约决定，可能随时调整
- ✅ **能确定拿到的**：不错过场次、不漏领奖励、不熬夜、不白发失败交易

请自行确认所在地区法规和 [Fatris 官方规则](https://fatris.fans/dapp/game) 是否允许自动化工具。本项目与官方无任何关联。

---

## 适合谁

**适合**：已经在玩、有多个号、经常漏领、想把脚本挂在电脑/服务器/Termux 长期跑的人。

**不适合**：找"稳赚/必中"工具的人、想放主钱包或大额资金的人、所在地区不允许的人。

---

## 安全与隐私

- **私钥不出本机**：只存在运行目录的 `wallets.json`，不上传、不回传。Windows 版自动收紧文件权限。
- **支持加密存储（可选）**：设置环境变量 `FTS_WALLET_PASSWORD` 后，`--init` 保存账号或运行 `--selftest`/`--dry-run`/`--run` 时会自动把 `wallets.json` 加密成 AES-256-GCM 密文（scrypt 派生密钥，随机 salt，篡改会被认证拒绝）。**不设密码就保持明文，不阻断运行**。⚠️ 环境变量可被同机 `/proc/<pid>/environ` 等途径读到，且写进 shell 命令会留在 history；请自行评估。JS 字符串不可变，明文无法可靠清零，真正的保护来自文件权限与加密。
- **授权按轮、有硬上限**：默认每轮只授权一轮票价；按场数最多 3 场、按 U 数最多 100 U；**不做无限授权**，`approve` 也不会锁定你的资金。v1.7.1 起「填 0 = 全部余额」已废弃。注意：减小额度减小的是 **spender 可划走的上限**，不是「资金占用」；已授权但尚未消耗的额度会一直留在链上，直到被消耗或撤销。
- **只读模式可验证**：`--probe` / `--selftest` 不需要私钥、不花一分钱。
- **完全开源**：代码在 `src/`，产物由 `build/build.py` 生成，`dist/` 也随仓库入库，可自行构建比对。
- **外联域名（可枚举）**：BSC RPC / WSS 节点、`fatris.fans`（网页合约探测）、`api.github.com` 与 `github.com`（检查更新、下载附件）、`registry.npmmirror.com` / `mirrors.huaweicloud.com` / `mirrors.cloud.tencent.com`（安装依赖，三个国内镜像）、`bsc-rpc.publicnode.com` / `bsc-dataseed3.bnbchain.org` / `rpc-bsc.48.club`（向导里的推荐人自动识别）、文档里提到的 `nodejs.org`。**没有后台服务，也没有把私钥或 `wallets.json` 主动外传的代码**；但「只跟 BSC 节点和游戏合约通信」是不准确的旧说法。
- **转账能力（默认关）**：`FLEX_DECISION` 开启后会转 BNB / USDT 给自有账号，`startGapFixer()` 会发 0 值自转，FTS 买卖会 `fillOrder` / `createOrder`。所以「完全没有转账能力」是不准确的旧说法 —— 这些路径默认关闭，且只面向你自己的账号。
- **依赖供应链**：`ethers` / `ws` 固定精确版本、带 `--ignore-scripts`，装完校验版本。**只用国内公开镜像**（npmmirror → 华为云 → 腾讯云，依次自动切换），官方源已禁用；可用环境变量 `FTS_NPM_REGISTRIES` 自定义镜像列表。npm 自身会校验 registry 返回的包完整性，但没有随仓库附带 lockfile，这是已知边界。

⚠️ `wallets.json` **就是你的私钥**。别同步网盘、别发聊天工具、别提交 Git，务必用专门的小号钱包。

> 加密用法：
> ```
> export FTS_WALLET_PASSWORD=你的密码  # 运行前提供（注意 history 风险）
> bash autofts.sh --run               # 检测到明文会自动加密
> ```

---

## 常见问题

**Q：能操控"不中奖"吗？**
不能。每轮由 Chainlink VRF 链上随机抽 2 人，客户端没有任何可影响的输入。唯一能做的是中奖后选择领不领额度（不领则 48 小时后作废，但门票钱也不会退，不建议）。

**Q：新版额度能转回老系统做固定 100U 吗？**
不能。桥接是单向的（`migrateOldQuota` 老→新），合约里没有任何新→老接口。

**Q：中奖了但没在 48 小时内领会怎样？**
奖励作废，额度不补。脚本默认会自动领取；如果你手动关了，记得自己盯着。

**Q：推荐人地址怎么填？**
直接回车即可，脚本会读链上的 `referrerOfV2` 自动识别你已绑定的推荐人（向导走 `bsc-rpc.publicnode.com` / `bsc-dataseed3.bnbchain.org` / `rpc-bsc.48.club`，运行时走节点池）；查不到就自动用零地址（无推荐人），不影响入场。

**Q：真的能赚钱吗？**
它保证"不漏领"，不保证"一定赚"。收益取决于你中奖的运气和 FTS 的价格。

**Q：会不会把我钱包里的钱转走？**
脚本里**没有把资金转到外部地址的能力**：入场、领取、授权、组机都只跟游戏合约交互。但「完全没有转账能力」不准确 —— 默认关闭的灵活资金决策会在你自己的账号之间转 BNB / USDT，nonce 自愈会发 0 值自转，FTS 买卖会对市场合约下单。真正的风险是私钥明文存本地，机器安全靠你自己；请用专用小号、只放小额资金。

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

## 许可证

MIT，见 [LICENSE](LICENSE)。

---

## 给开发者

源码在 `src/`，`build/build.py` 把引擎注入两个模板，生成 `dist/` 里的单文件脚本与 `SHA256SUMS.txt`；仓库里的 `0041995/FTS-Queue-Bot` 是唯一官方仓库。

```bash
python3 build/build.py              # 产物在 dist/，同时生成 SHA256SUMS.txt
cd dist && sha256sum -c SHA256SUMS.txt
bash -n dist/autofts.sh
node --check src/core.js && node --check src/probe.js && node --check src/update.js
npm install ethers@6.15.0 --no-audit --no-fund --ignore-scripts --no-save
node test/sendtx-nonce.js           # nonce 重发回归测试
node test/approve-guard.js          # 授权额度边界（需 ethers）
node test/claims-flex.js            # 领取健壮性 / 灵活资金决策（需 ethers）
node test/semaphore-concurrency.js  # 并发闸门不顶穿
node test/rate-limits.js            # 并发/吞吐参数保护
node test/node-pool.js              # 多节点分层/溢出
node test/node-and-install.js       # 节点池清单/探测加严/依赖安装无交互
node test/alignment-fatris.js       # 与 fatris.fans 官网合约/ABI 对齐回归
node test/wallet-crypto.js          # 钱包加密（AES-GCM）
node test/auto-encrypt.js           # FTS_WALLET_PASSWORD 自动加密
node test/web-sync.js               # 网页合约探测
node test/trade.js                  # FTS 自动买卖逻辑
node test/daily-limit.js            # 每日场次限制
node test/safety-guards.js          # 授权上限 / 同步白名单 / 现货价 / ABI 兜底
node test/update-vercmp.js          # 版本比较 / 校验和 / 限流分类
node test/dep-install.js            # 依赖安装镜像切换
node test/release-consistency.js    # 版本号与发行产物一致性
node test/perf-guards.js            # v1.8.0 资源占用护栏（定时器/节流表/节点选择等价性）

# 模拟链端到端测试（本地仿真 BSC 节点 + 仿真官网，不联网、不花钱，共约 5 分钟）
node test/sim/scenarios.js          # 21 个运行场景：正常/中奖/超时/限流/半残节点/断线/极限…
node test/sim/modes.js              # 发行脚本 8 个命令全模式 + 崩溃自愈
npm test                            # 一键跑全部单元测试（等价 test/run-all.js）

# 真实链测试（只读、不需要私钥、不花钱；需要外网可达 BSC 节点）
node test/real/bench.js             # 节点并发-延迟曲线 / 429 触发点 / 出块间隔 / revert 文本核对
node test/real/stress-real.js       # 100 账号 × 真实主网 selftest/dry-run/run 压测
```

关键配置：`QUEUE_ADDR`（新队列）、`MINER_MODE`（old/new/both）、`MINER_USD`、`CLAIM_WIN`、`FLEX_DECISION`（灵活资金决策，默认 false）、`GAME_URL` / `WEB_AUTO_SYNC`（默认 false）/ `WEB_SYNC_ALLOW_FUNDS_KEYS`（默认 false）、`TRADE_BUY_ENABLED` / `TRADE_SELL_ENABLED`（默认 false）、`AUTO_UPDATE`（默认 false）。完整字段见 `config.example.json`。

**换合约不用改代码**：游戏网页会把合约地址写在 `VITE_P2_*` 映射里。脚本会做**有上限的抽样扫描**——从配置的页面出发，抓同域页面链接、递归 2 轮 JS chunk，解析字面量 `VITE_*` 映射；VITE 键缺失时还会用 ABI 函数特征做**提示性**识别（v1.7.1 起该结果不写回配置）。校验链上代码存在后，只有非资金字段且显式允许时才写回 `config.json`。

- 启动时后台**轻量扫描**（最多 8 个 JS，且默认不自动同步）
- `--probe` 开头的网页探测走**完整扫描**（最多 15 页 / 40 个 JS）

**自动更新**：默认关闭；开启后引擎启动即检测一次新版本，之后每 20 分钟检查，发现后只在空闲窗口应用，超时也**不会**强制打断抢单。发布由维护者打 `v*` tag 触发，Release 正文取自 `RELEASE_NOTES.md`。
