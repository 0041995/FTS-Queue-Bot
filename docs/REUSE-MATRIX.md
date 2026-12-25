# 复用矩阵：原 FTS-Queue-Bot 模式 → v1.12.0（含 v1.11.0 基线）

本文件回答一个问题：**v1.11.0 里哪些是原仓库 v1.8.6 已有的模式/代码，哪些是新增或改动的？** v1.11.0 是原仓库的原地升级（基于 v1.10.0），不是新项目：仍然是 `src/core.js` + 新增的 `src/v9.js`（V9 / FStar 入场、浏览器、验证码引擎，构建时内嵌）、`templates/`、`build/build.py`、`dist/` 的旧五个发行产物 + `SHA256SUMS.txt`，运行时仍是一个系统脚本。新增的 V9/FStar 模块是**原仓库的新增源码**，放在 `src/v9/` 并由 `build/build-v9.mjs` 打包成 `src/v9.js` 入库；不是另起一个 CLI、管理面板或仓库。

> 最后核对：2026-12-21。**v1.11.0 是基于 v1.10.0 的原地升级**（下表的“去处/语义”列中的 v1.10.0 内容仍成立，v1.11.0 的增量见文末第 5 节：FStar 自动领取、每日场次新语义、删单账号 + `wadmin`、免密码自动加密、验证码单开关自动 OCR、双币统一与 `SITE_DISCOVERY`、FTS 灵活资金、无限授权优先、登录竞态重试、V9/FStar 并行、向导重排、旧系统自动装 Node、旧脚本自动更新兼容）。仓库结构、文件去处与复用关系不变（版本号/附件名已更新为 1.11.0）。测试数字与最终结果以 [TEST-REPORT.md](TEST-REPORT.md) 为准。

## 1. 原仓库资产 → v1.11.0 去处（v1.10.0 基线表）

| 原 FTS-Queue-Bot 模式 / 资产 | v1.11.0 去处 | 复用 / 改动 / 新增 | 语义调整与边界 | 对应测试（以最终仓库为准） |
|---|---|---|---|---|
| 单文件脚本 + 模板 + `build/build.py` + `SHA256SUMS.txt` + 更新器（`update.sh/ps1/js`） | 同一构建链；`build.py` 把 `src/core.js`、`src/v9.js`、`src/probe.js`、`src/update.js` 注入 `templates/autofts.sh.tpl` / `autofts.ps1.tpl` | **复用并扩展** | 产物仍是旧五个 + `SHA256SUMS.txt`（扩展附件齐全时一并汇总 `.crx` / `.zip` / `extension-id.*` / 扩展公钥）；新增扩展产物 `dist/autofts-extension-1.10.0.zip/.crx`、`dist/extension/`（不是系统脚本依赖）。`src/v9.js` 是构建产物，仓库入库，普通用户运行不需要 esbuild | `release-consistency` 等（见 TEST-REPORT） |
| 8 个命令与编号式 `--init` 向导（原 1–17 项） | 命令不变；菜单末尾追加 `[18] 浏览器自动化`、`[19] 验证码兜底`、`[20] 子币 / FStar（星辰计划）` | **复用 + 追加** | 原 1–17 项流程、编号、文案风格不变；新设置全部有默认值，不跑向导也能工作 | 向导/发行一致性检查（以最终仓库为准） |
| `CFG` 配置加载与 `validateCfg()` 校验 | `src/core.js` 配置区新增 `BROWSER_*` / `EXTENSION_*` / `CAPTCHA_*` / `FSTAR_*` 及 V9 默认值 | **复用 + 扩展** | **`QUEUE_ADDR` 默认从 V8 改为 V9**；旧 `config.json` 显式写旧值不会被自动覆盖（迁移见 MIGRATION）。旧字段全部保留；`FSTAR_ROOMS` 与 `ROOMS` 独立 | 配置/发行测试（见 TEST-REPORT） |
| `wallets.json` + 可选 `FTS_WALLET_PASSWORD`（scrypt + AES-256-GCM） | v1.11.0 起自动加密 v2（`secret.key`，AES-256-GCM + scrypt，私钥与地址都在密文里）；`config.json` 的 `UPDATE_TOKEN_ENC` 同密钥加密 | **改动（向后兼容）** | 仍然本地私钥只来自 `wallets.json`；明文文件首次运行自动迁移；旧版 v1 密码文件设一次 `FTS_WALLET_PASSWORD` 自动迁移；不再有密码提示。详见第 5 节 | `wallet-crypto` / `auto-encrypt` / S21 / S37 / M10 / M11 |
| `RpcManager` / `NodePool`（15 节点、独立闸门、冷却分级、`contractFor(p,addr,abi)`） | 继续为 V9 与 FStar 的链上读取/发送服务 | **复用** | 节点清单与调度参数本次未改；V9 读写走同一套 `mgr.rpc`；FStar 每块多读一组 FStar 房间（`getFStarSharedState`，独立缓存） | 旧 `node-pool` / `node-and-install` 等 + 新测试 |
| `getSharedState` / WS `newHeads` / 每块刷新 | V9 的 `getSharedState` 改为 V9 字段；新增 `getFStarSharedState` | **改动 + 新增** | V9 与 FStar 的 expectedRound / 房间配置 / 今日场次 / 风控分开缓存；任何一路失败不拖垮另一路 | 旧模拟链 + 新测试 |
| `QUEUE_ABI`（V8 函数） | 保留并新增 `expectedRound`、`enterQueueWithPermit(room, (player,room,round,expiry,nonce), bytes)` | **改动** | `enterQueue` 仍在 ABI 中供兼容/只读，但**不再作为入场调用**；旧领取/退款/组机函数仍在 ABI 中，但不在 V9 上验证 | 旧 `alignment-fatris` + 新 V9 测试 |
| `snipeWithState`（V8 `enterQueue` 入场） | `src/core.js` 的 V9 入场：风控检查 → `ensureFunds` → 每日限制 → `expectedRound` → `V9ENGINE.acquirePermit('v9')` → `sendTx` 调 `enterQueueWithPermit`；FStar 由同一 tick 的 `snipeFStarWithState` 处理 | **重写入场路径 + 新增 FStar** | 许可失败/响应不完整只跳过本轮、不发旧 `enterQueue` 交易；dry-run 也走许可申请但不广播；只有确认上链才记场次 | 新 V9/FStar 测试（见 TEST-REPORT） |
| `sendTx`（gas、nonce、重发、交易确认） | V9 入场与 FStar 入场、FStar `approve` 都经 `sendTx` | **复用** | 沿用旧交易发送/确认/重试思路；V9/FStar 调用方只改合约、方法名与参数。是否发送真实交易仍由 `MODE` 决定（dry-run 不上链） | 旧 `sendtx-nonce` / `approve-guard` 等 + 新测试 |
| `ensureFunds` / USDT 授权上限（v1.7.1 边界） | V9 入场继续用 `ensureFunds`（USDT）；FStar 新增 `ensureFStarFunds`（只授权本轮精确票价 FTS 给 FStar 队列） | **复用 + 新增 FStar 分支** | FStar 不使用 USDT；两套资金检查互不影响。旧 `APPROVE_*` 上限语义未改为无限授权；FStar 永不做无限授权 | 旧 `approve-guard` / `claims-flex` 等 + 新测试 |
| `entry-counter.json` / `DAILY_ENTRY_LIMIT`（V9 每日限制） | V9 继续使用 `entry-counter.json`；FStar 新增 `fstar-entry-counter.json` 与 `FSTAR_DAILY_ENTRY_LIMIT` | **复用 + 新增独立计数** | FStar 计数不占也不受 V9 的限制；FSTAR 本地限制是每日合计上限（0 = 不额外限制）；链上各自每日额度与熔断仍独立生效 | 旧 `daily-limit` + 新测试 |
| 风控（v1.8.6 公告里提到但未实现） | 新增 `isCircuitTripped('v9'/'fstar')`，在入场前检查；读取失败按熔断（fail-closed） | **新增** | `circuitTripped=true` 暂停对应通道的新入场，等待官方恢复；不绕过官方风控；缓存 4 秒 | 新测试（见 TEST-REPORT） |
| V9 许可 API `/api/entry-permit`（v1.8.6 公告里只观察、未接入） | 新增 `src/v9/permit/client.mjs` + `entry.mjs`：`challenge → personal_sign → session → permit` | **新增（原仓库新源码）** | 用本地钱包做 EIP-191 签名；不伪造、不重放旧挑战；授权请求优先走受管浏览器页面上下文，失败降级 Node 最小请求头；`--dry-run` 也真实请求许可但不广播交易 | 新测试 |
| FStar 子币（v1.8.6 时官方未公布，旧 README 只是观察） | 新增：官方门户 `/fstar/` 已上线；`FSTAR_*` 配置、FStar ABI、`getFStarSharedState`、`snipeFStarWithState`、`ensureFStarFunds`、FStar 许可通道（`profile='fstar'`） | **新增（原仓库新源码）** | FStar 用 `FSTAR_ROOMS`（默认 0,1,2）与独立队列/API，门票用 FTS 支付并对 FStar 队列精确授权；`enterQueueWithPermit(room, permit, signature)` **无 referrer**；仅自动入场，FStar 其它玩法不在范围；真实 FStar 入场未验证 | 新测试 / 只读（见 TEST-REPORT） |
| 受管浏览器、CDP、环境画像、错峰（新增能力） | `src/v9/entry.mjs` + `src/v9/browser/{installer,launcher,page,cdp}.mjs` + `environment/profiles.mjs` + `network/proxy.mjs` | **新增（原仓库新源码）** | 默认 `BROWSER_AUTO=true`；`BROWSER_PATH` / 系统浏览器 → `browser-cache/` → 自动下载 Chrome for Testing（Windows/Linux x64）；Termux 尝试 `pkg install -y chromium`；失败/`BROWSER_AUTO=false` 告警并降级 Node 最小请求头。按账号确定性生成自洽环境画像；`BROWSER_STAGGER_MS` 错峰。一个受管浏览器进程服务全部账号，按通道+账号隔离页面上下文；**不是新 CLI，也不是独立浏览器管理器进程** | 新测试（安装器/浏览器集成如已覆盖，见 TEST-REPORT） |
| 验证码兜底（新增能力） | `src/v9/captcha/{manager,parse,strategies}.mjs` + `entry.mjs` 接入；`CAPTCHA_*` 配置 | **新增（原仓库新源码）** | `manual` 默认（TTY 交互；无 TTY 用 `logs/captcha-answer-<通道>-<地址前6位>.txt`，最多等 180 秒后暂停该账号）；`local-command` 用 `CAPTCHA_COMMAND`（图片路径参数，stdout 最后一行）；`external` 显式 `CAPTCHA_MODE=external` + `CAPTCHA_EXTERNAL_URL`；`disabled` 立即暂停。最多尝试/退避/暂停；答案不写日志/状态 | 新测试 |
| 可选 MV3 扩展（新增可选产物） | `extension/` 源码、`build/build-extension.mjs`、`dist/autofts-extension-1.11.0.{zip,crx}`、`dist/extension/` | **新增（原仓库新源码/可选产物）** | 固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`；只提供页面状态线索与白名单同源页面上下文请求，不持私钥、不签名、不广播；`EXTENSION_MODE=auto` 失败明确降级 CDP-only，Termux 强制禁用。旧仓库没有扩展，因此没有旧扩展兼容问题 | `node build/build-extension.mjs --verify`（无需私钥）+ 扩展自测 |
| 旧 V8 领取 / 退票（`claimRefundAndAirdrop` / `claimRefundOnly` / `claimWin`） | `claimLoop` 等保留 | **保留，未在 V9 验证** | V9 队列 ABI 里保留了若干同名函数，但本次没有验证它们在 V9 上的行为/额度/领取窗口；默认逻辑未改，不承诺 V9 兼容 | 旧测试仅证明旧 V8 行为；新测试不声称 V9 领取 |
| 旧矿机 / 组机 / 矿机领取（`formLP`、`claimWin`、V8 矿机额度、`miningVault`） | `minerLoop` / `miningClaimLoop` 等保留 | **保留，未在 V9 验证** | 继续按旧 V8 地址/ABI/开关；README 不声称 V9 已支持，FStar 矿机 / 分红更不在自动范围 | 旧测试 |
| FTS 自动买卖（市场合约 `createOrder` / `fillOrder`） | `startTrading` 等保留 | **保留，未在 V9 验证** | 市场合约地址默认值未改；默认关闭；不纳入 V9 入场验证范围 | 旧 `trade` 测试 |
| 灵活资金决策（`FLEX_DECISION`，跨账号 BNB/USDT 调拨） | 保留 | **保留** | 默认关闭；本次未改也不新增自动调拨；不参与 FStar 门票（FStar 用 FTS，只看本账号余额） | 旧 `claims-flex` 等 |
| 网页合约探测 `src/probe.js` / `WEB_AUTO_SYNC` | 保留；`probe.js` 的默认队列/健康检查地址改为 V9 队列 | **改动默认值 + 保留流程** | 仍默认关闭；V9 地址默认已内置；本次未把 FStar 门户纳入网页同步，也不依赖网页同步来跑 V9/FStar。`--probe` 仍做旧式网页合约扫描 + 链上只读探测 | 旧 `web-sync` / `probe`；`alignment-fatris` 已随 V9 默认值同步（以最终仓库为准） |
| 自动更新 `UPDATE_*` / `update.js` | 保留 | **复用** | 更新只替换 `autofts.sh` / `autofts.ps1`，不动配置/钱包/日志/`browser-cache/`/`extension/`；升级到 v1.10.0 后旧自动更新流程继续可用 | 旧 `update-vercmp` 等 |
| 旧测试框架（`test/*.js`、`test/sim/*`、`test/real/*`） | 保留并同步必要的断言；新增 V9/FStar 相关测试 | **复用 + 新增** | 旧测试多数是 V8 语义，只能证明旧功能回归；V9/FStar 由新增测试覆盖；最终测试文件清单与结果见 TEST-REPORT | 见 TEST-REPORT |
| README / RELEASE_NOTES / config.example.json | 更新至 v1.10.0（增量修改，保留旧章节历史）；新增 `docs/*` | **复用 + 更新** | 旧 V9 公告改为“v1.10.0 已适配”；旧 `QUEUE_ADDR` 需迁移；FStar 从“未公布/预留”改为“已上线并已接入”；不编造未验证结果 | 文档审阅 + 配置示例 JSON 校验 |

## 2. 新增源码的来源说明（不是新项目）

- `src/v9.js`：由 `src/v9/entry.mjs` 及 `src/v9/**` 模块经 `build/build-v9.mjs`（esbuild）打包出的 CJS 单文件，内嵌到系统脚本中；同时保留打包产物入库，普通用户 `python build/build.py` 不需要 esbuild。
- `src/v9/` 下的模块（browser / captcha / permit / wallet / environment / chain / network / http / extension identity / platform / redact / errors / util）是为本仓库 v1.10.0 新增的源码；它们不是从旧仓库 v1.8.6 已有的模块。实现模式在必要处复用旧仓库经验（例如节点池/退避/日志脱敏/配置容错），但 V9/FStar 的许可、浏览器、验证码路径是新代码。
- `extension/` 与 `build/build-extension.mjs` 是可选扩展源码/构建脚本，与系统脚本发行产物分离；不打包进 `autofts.sh` / `autofts.ps1`。
- 本仓库**没有**新 CLI、没有新的本地管理面板、没有 SQLite/服务进程、也没有新的仓库；运行入口仍是 `autofts.sh` / `autofts.ps1`。

## 3. 明确没有复用 / 没有迁移的内容

| 内容 | 原因 / 处理 |
|---|---|
| 旧 V8 队列 `0xe2E751…96bF` 作为入场默认 | 官网 `VITE_P2_QUEUE` 已指向 V9；入场默认改为 V9 队列。旧配置显式旧值不会被自动覆盖，需手工迁移 |
| 旧 `enterQueue(uint8,address)` 直接入场 | 不再作为入场路径；入场必须走 `enterQueueWithPermit` 官方许可 |
| 旧 `/api/entry-permit` 单次调用假设 | 当前官方已是 `challenge → session → permit` 多步流程；FStar 是 `/api/fstar-permit` 同类流程 |
| V8 专用地址 / ABI 当作 V9 已支持 | 不声称；旧模块保留但 V9 兼容未验证；README 明确说明 |
| 旧“V8 钱包格式/私钥加密”改动 | 不改：`wallets.json` 格式与加密方式保持原样（这与“另起新项目时换新钱包库”不同） |
| TokenPocket 适配器 / 浏览器钱包签名 | 本仓库不使用 TP 连接器，也不控制浏览器钱包；本地私钥用 EIP-191 签名。真实 TP 基线只作为兼容性背景，未采集原生行为（见 TOKENPOCKET-BASELINE） |
| 新 CLI、新管理面板、新仓库、新钱包库 | 均未引入；保持原仓库形态与命令入口 |

## 4. 依赖与构建

| 依赖 | 版本 | 用途与阶段 |
|---|---|---|
| `ethers` | `6.15.0`（固定） | 运行时：钱包、EIP-191 签名、合约 ABI、交易发送 |
| `ws` | `8.18.0`（固定） | 运行时：WSS 订阅 |
| `fflate` | `0.8.2` | **已打包进 `src/v9.js`**（Chrome for Testing 解压用），运行时不需要单独安装；扩展构建（`build-extension.mjs`）时需要本机有 `fflate@0.8.2` |
| `esbuild` | `0.25.12`（维护者构建时） | 仅 `node build/build-v9.mjs` 重新生成 `src/v9.js` 时需要；不参与普通 `build/build.py` 或 Release 运行 |

- 运行环境：Node.js 18+（原仓库要求不变）；受管浏览器/扩展相关能力需要本机 Chromium/Chrome/Edge 或允许自动下载。
- `src/v9.js` 已入库；维护者改 `src/v9/**` 后需在仓库根安装 `esbuild@0.25.12` 并运行 `node build/build-v9.mjs` 重新生成，再运行 `python build/build.py`。
- `build-extension.mjs` 需要本机签名私钥 `build/extension-key.pem`（不入库）；只校验已有产物用 `node build/build-extension.mjs --verify`（不需要私钥）。


## 5. v1.11.0 增量（基于 v1.10.0，2026-12-21）

v1.11.0 仍然只改原仓库源码/模板/构建链/测试，没有新增仓库、CLI 框架或服务进程。增量全部落在既有文件里：

| 能力 | 代码去处 | 复用 / 改动 / 新增 | 边界与说明 | 对应测试 |
|---|---|---|---|---|
| FStar 子币自动领取 | `src/core.js`（`fstarClaimLoop`、`claimFStar* / computeFStarClaimMinOut / computeV9ClaimWinMinOut`、FStar 队列 ABI 的 `claimRefundAndAirdrop / claimWin / claimRefundOnly / getUserRoundStatus / getRoundInfo`、`buybackBps / router / winClaimFloorFts`） | **复用 V9 领取机制 + 新增 FStar 分支** | 与 V9 `claimLoop` 同构（节流/预检/终态短路/确认）；`CLAIM_WIN_SLIPPAGE_BPS=300`；`FSTAR_ERC20_ABI` 补 `transfer`；真实链上领取未验证 | S31/S32、`claims-flex.js` |
| 每日场次 0 = 0 场 | `src/core.js`（`DAILY_ENTRY_LIMIT_ENABLED / FSTAR_DAILY_ENTRY_LIMIT_ENABLED`、`checkEntryLimit / checkFStarEntryLimit`、`snipeV9WithState` 检查前置）、模板向导 | **语义改动（兼容旧数值）** | 开关开启时 0 = 0 场；不限 = 关闭开关；达到上限零交易；单账号覆盖 | S8（5 子场景）、`daily-limit.js`（21 项）、M10/M11 |
| 账号管理删单账号 + `wadmin` | `src/core.js`（`cmdWalletAdmin`：count/list/list-text/check/add/del/clear/limit/detect-referrer/set-update-token/token-status/get-update-token/legacy-snipe-*/encrypt）、两个模板向导 `[1] 账号管理` | **新增内部子命令 + 向导改动** | 自动解密/加密、原子写入、EIP-55 规范化；exit 2 重复 / 3 不匹配 / 4 格式；修“添加账号写入失败” | S37（35 项）、M10/M11 |
| 免密码自动加密 | `src/core.js`（`AUTO_ENC_VERSION=2`、`getOrCreateSecretKey/readSecretKey`、`autoEncryptWallets`、`encryptConfigSecret/decryptConfigSecret`、`TOKEN_ENC_PREFIX='ftssec1:'`）、模板向导 Token 保存、`src/update.js` / `scripts/update.sh` / `scripts/update.ps1` 解密 | **新增机制 + 兼容旧格式** | 只加密私钥/钱包地址（wallets.json 整体）与 GitHub Token（UPDATE_TOKEN_ENC）；无密码提示；v1 旧文件设一次 `FTS_WALLET_PASSWORD` 迁移 | S21/S37、`auto-encrypt.js`（12 项）、`wallet-crypto.js`、`update-mock.js`（27 项） |
| 验证码单开关 + 自动 OCR | `src/v9/captcha/auto-solver.mjs`（新增）、`src/v9/captcha/manager.mjs / strategies.mjs / parse.mjs`、`src/v9/entry.mjs`、`src/v9.js`（重建）、模板向导 `[6]` | **改动（移除用户命令/外部/人工配置）** | 只有 `CAPTCHA_AUTO_SOLVE` 开关；ddddocr 优先、tesseract.js 兜底，自动装到 `captcha-solver/`；有界重试后暂停；真实 OCR 准确率未验证 | S29/S30（含 S30b 关闭）、`v9-engine.test.mjs`（13/13） |
| FStar 与 V9 统一 + 站点自动探测 | `src/core.js`（`WEB_CONTRACT_MAP / WEB_DERIVED_MAP` 扩 FStar 键、`probeWebContracts / extractDerivedAndPermitInfo / discoverSiteConfig / validateContractAddresses / validateDerivedUrls`、`SITE_DISCOVERY`）、模板向导 `[3]/[6]` | **复用 V9 探测 + 扩展 FStar 字段与许可方式** | `GAME_URL` 主域名或任意页面；只内存覆盖，不写文件；`getCode` + 同源校验；向导清旧手填 FStar 字段 | `web-sync.js`、`node-and-install.js`（78 项）、S36、M4/M10/M11 |
| 灵活资金 FTS | `src/core.js`（`tryFlexTopUp(inst, 0n, 0n, ticketFts)`、`FLEX_DONOR_KEEP_FTS`） | **扩展现有 USDT/BNB 调拨** | `FLEX_DECISION + FLEX_FUND_AGGREGATION`，独立节流 | S33、`claims-flex.js` |
| 无限授权优先 + 回落官网页面金额 | `src/core.js`（`computeApprovePlan / approveEntryAllowance / MAX_UINT256 / APPROVE_MODE=infinite|webpage|rounds|usd`、`FSTAR_APPROVE_WEB_ROUNDS`） | **改动 `ensureFunds` / `ensureFStarFunds` 授权策略** | 无限被拒 → 官网页面金额；非零授权预检失败先归零；旧有限模式保留 | S1/S7/S27、`approve-guard.js`、`claims-flex.js` |
| 登录竞态重试 | `src/v9/permit/client.mjs`（`permit_login_retry`、`BAD_LOGIN_SIGNATURE / CHALLENGE_EXPIRED / SESSION_EXPIRED` 处理、同账号同通道串行）、`src/v9.js`（重建） | **改动登录重试策略** | 换全新挑战最多 4 次（退避+抖动）；`SESSION_EXPIRED` 重认证一次；网络错误日志区分 | S28b/S34/S35、`v9-engine.test.mjs` |
| V9/FStar 并行入场 | `src/core.js`（`await Promise.all([runV9, runFstar])`） | **改动 tick 调度** | 同账号交易仍 nonce 互斥串行 | S34 |
| 向导重排 7 大分类 | `templates/autofts.sh.tpl`、`templates/autofts.ps1.tpl` | **重构菜单层级** | bash / PowerShell 一致；支持 `FTS_ALLOW_PIPE_INIT=1` 管道输入 | M10（24 项）/M11（22 项） |
| 旧系统 / 缺 npm 自动装依赖 | 两个模板（`ensure_node_npm / install_node_binary / linux_pkg_update_install`、`Ensure-Node / Find-NodeExe`）、`scripts/update.sh`、`scripts/update.ps1` | **新增启动前引导** | Termux pkg；Linux 包管理器；官方 Node 二进制到 `runtime/node`；Windows winget / zip；再装 ethers/ws | `node-and-install.js`（78 项）、`update-mock.js`（27 项） |
| 推荐人三级解析 | `src/core.js`（`detectReferrerFor`：`referrerOfV2` → `referralAdapterOf().referrerOf` → `fetchBindingReferrer` `/api/game-stats/bindings/user/`）、模板向导添加账号 | **改动检测顺序** | 与官网前端 `uC()` 一致；修“显示无关系/推荐人检测异常” | S36、S37、`alignment-fatris.js`（105 项） |
| 旧脚本自动更新兼容 | `src/update.js`（`UPDATE_TOKEN_ENC` 解密、`FTS_GITHUB_API_BASE`）、`scripts/update.sh` / `update.ps1`（Node 引导 + Token 解密） | **兼容扩展** | 仍兼容明文 `UPDATE_TOKEN` / `FTS_UPDATE_TOKEN`；v1.10.0 可直接 `--update` | `update-mock.js`（27 项）、`update-vercmp.js`、M8 |
| 模拟链 / 测试 | `test/sim/mock-chain.js`（Router、FStar referral adapter、buybackBps、claimWin 校验、approve 拒绝注入、MockPermitApi 生产同款挑战/竞态/过期/延迟/并发统计、MockSite）、`test/sim/scenarios.js`（S31–S37）、`test/sim/modes.js`（M10/M11）、`test/update-mock.js`（新增）、`test/run-all.js`（22 项） | **复用 + 新增** | 全部本地回环，不联网、不发真实交易 | 见 [TEST-REPORT.md](TEST-REPORT.md) |

---

## 6. v1.12.0 增量（基于 v1.11.0；2026-12-26）

> v1.12.0 是在 v1.11.0 之上的原地增量：**既有架构全部复用**（许可签发链、许可/链上解耦、节点池/nonce、验证码回落、安全护栏、三平台脚本、可选 MV3 扩展），新增能力以独立模块 `src/v9/ops/*`（打进 `src/v9.js`，`globalThis.__FTSV9.ops`）提供纯逻辑，`src/core.js` 只做接线。

| v1.12.0 能力 | 去处（文件 / 函数） | 复用 / 改动 / 新增 | 语义与边界 | 对应测试 |
|---|---|---|---|---|
| 多代理池 | `src/v9/ops/proxy-pool.mjs`（`ProxyPool` / `normalizeProxyEntry` / `proxyIdFor` / `maskProxyRaw`）、`src/core.js`（`opsInit`、`permitGate`、`[代理池]/[代理调度]` 日志） | **新增** | 每代理安全容量 C 令牌桶 + 滑动时间窗 + 冷却/封禁 + 类型/地域；未配置 `PROXY_POOL` = 直连旧行为 | `ops-modules.test.mjs`、S38、S43、S44 |
| 代理传输层 | `src/v9/ops/proxy-transport.mjs`（`parseProxyEndpoint` / `socks5Connect` / `httpConnectTunnel` / `requestViaProxy`） | **新增** | HTTP/HTTPS 代理 + SOCKS5（含认证）；`entry.mjs` `createProxiedTransport` 严格/降级直连策略 | `ops-modules.test.mjs`（本地 HTTP 代理与 SOCKS5 回环）、S38–S40 |
| 钱包-代理-RPC 亲和 | `src/v9/ops/affinity.mjs`（`AffinityScheduler`） | **新增** | 粘性、摊开、剩余容量优先、地域匹配绝不跨地域错配 | 单测、S38–S40 |
| 封禁归因 | `src/v9/ops/attribution.mjs`（`BanAttributor` / `classifyPermitOutcome` / `classifyPermitError` / `verdictKey`）、`src/core.js`（`recordPermitEvidence` / `processAttribution` / `handleWalletBanVerdict`） | **新增** | nginx 403 → IP；多钱包失败+干净代理恢复 → IP；多干净代理仍被拒 → 钱包受限；CAPTCHA 仅 IP 冷却 | 单测、S39、S40 |
| 新钱包自动创建 | `src/core.js`（`createAndFundWorkingWallet` / `buildInstance`）、`wallets.json` 新字段 | **新增（默认关闭）** | `WALLET_AUTO_CREATE + WALLET_PARENT_ACCOUNT`；私钥不落日志、加密登记、下发最小 BNB+USDT | S40 |
| 日终归集 | `src/v9/ops/sweep.mjs`（`sweepSafety` / `planNativeStep` / `planWalletSweep` / `runWalletSweep`）、`src/core.js`（`makeSweepChain` / `sweepAllWallets` / `cmdSweep` / `startSweepScheduler` / `isManagedWorkingWallet`）、模板 `--sweep` | **新增（默认关闭）** | 先代币后 BNB 预留 1.3× gas、精确余额、灰尘跳过、白名单/主账户受保护、txHash 对账防重发、状态回写 | 单测、S45 |
| 节点静默失败检测 | `src/v9/ops/silent-failure.mjs`（`classifyRpcOutcome` / `SilentFailureTracker` / `crossCheckRead` / `verifyReceipt` / `verifyTransaction` / `reconcilePendingTx` / `PendingTxRegistry`）、`src/core.js`（`markNodeSilent` / `readConsensus` / `verifyTxOnChain` / `reconcileAfterConfirmTimeout`） | **改动** `sendTxInner` 发送/确认路径 + 关键读 | `SILENT_FAIL_DETECT` 默认开；发出后核验、超时对账后同 nonce 重发、状态滞后交叉核验切换 | 单测、S41、S34 回归 |
| Gas 节省 / 统计 | `src/v9/ops/gas-policy.mjs`（`computeLegacyGasPrice` / `computeGasLimit` / `evaluateGasAlert` / `GasLedger`）、`src/core.js`（`scaled` / `buildFeeParams` / `recordTxGas` / `loadGasStats` / `saveGasStats`） | **改动** `scaled/buildFeeParams`（`GAS_ACCELERATE` 默认 false）；**新增** 统计与告警 | `GAS_ACCELERATE=false` 默认不加价；`GAS_MULT / GAS_MIN_GWEI / GAS_MAX_GWEI` 可读 `config.json`；gasLimit 105% 封顶；预检零广播 | 单测、S42 |
| 资源不足提醒 | `src/v9/ops/capacity.mjs`（`evaluateCapacity` / `formatCapacityAlert`）、`src/core.js`（`capacitySnapshot` / `reassessCapacity` / `OPS.admitted`） | **新增** | P×C<W 告警（P/W/C/缺口/建议/风险）+ `logs/alerts.jsonl`；warn / throttle / block（exit 31，`CAPACITY_ACK`） | 单测、S43、S44 |
| 配置 / CI / 发行 | `config.example.json` 新增 30+ 字段、根 `package.json`、`.github/workflows/release.yml`（版本一致步骤 + 24 项测试）、`test/release-consistency.js` | **扩展** | `VERSION = package.json = extension/manifest.json`；附件名 `autofts-extension-1.12.0.*` | `release-consistency.js` |
| 模拟链 / 测试 | `test/sim/mock-chain.js`（`MockProxy`、`silentDrop` 返回真实 hash、`silentHiddenReceipt`、`staleState`、`rejectWallet`）、`test/sim/scenarios.js`（S38–S45、`--ops`、`pumpBlocks`）、`test/ops-modules.test.mjs`、`test/ops-sim-e2e.js`、`test/run-all.js` | **扩展** | 全部本地回环；旧 22 套回归保留（4 套仅补桩/适配断言） | 24/24 套 PASS |
