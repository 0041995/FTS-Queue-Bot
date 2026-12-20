# v1.11.0 — FStar 子币自动领取 + 每日场次新语义 / 单账号删除 + 免密码自动加密 + 验证码单开关自动 OCR + 双币统一与站点自动探测 + 向导重排 + 旧系统自动装 Node + 并发登录/无限授权/并行入场修复

发布日期：2026-12-21。基于 v1.10.0。**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1` 即可；旧 `config.json` / `wallets.json` 自动兼容（旧验证码字段、旧每日场次数值、明文 `UPDATE_TOKEN`、旧版 v1 密码加密钱包见第 14 节）。**不需要手动设置任何密码、验证码命令或 FStar 合约地址。** 本轮没有发送任何真实链上交易（详见第 16 节与 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。

## 1. FStar 子币自动领取（与 V9 母币同一套领取机制）

- **领取循环**：`fstarClaimLoop` 与 V9 `claimLoop` 同构——定时扫描 / 节流冷却 / `staticCall` 预检 / 终态短路 / 广播后后台确认；由 `CLAIM_WIN`、`CLAIM_INTERVAL_MS`、`FSTAR_ROOMS` 等既有开关控制，不需要新开关。
- **按链上状态分派**（`getUserRoundStatus` 的 `joined / isWinner / refundClaimed / winClaimed` + `getRoundInfo` 的 `state / winnerClaimDeadline`）：
  - `state=2` 未中奖 → `claimRefundAndAirdrop(room, round)`（返利 + 空投）；
  - `state=2` 中奖 → `claimWin(room, round, minFstarBought)`（中奖奖励）；
  - `state=3` 超时 → `claimRefundOnly(room, round)`（只退门票）；
  - 未参与、未结算（state 0）、中奖窗口已过、已领过（refund/win 各自独立记录）→ 不发交易；同一轮不会重复领取。
- **`claimWin` 最小输出与官网一致（V9 与 FStar）**：
  - V9：`minFtsOut = max(winClaimFloorFts(room), router().getAmountsOut(票价, [USDT, FTS]) × (1 − CLAIM_WIN_SLIPPAGE_BPS/10000))`；
  - FStar：`minFstarBought = buybackBps()/10000 × router().getAmountsOut(ftsIn, [FTS, FSTAR]) × (1 − 滑点)`，任一读数/报价失败回落 `1`（不阻断领取）；
  - 滑点 `CLAIM_WIN_SLIPPAGE_BPS` 默认 `300`（3%，范围 0–5000）；旧 `claimWin` 调用改为带最小输出参数。
- **FTS 划转修复**：`FSTAR_ERC20_ABI` 补上 `transfer`（灵活资金 FTS 凑单会调用 `ftsToken.transfer`，缺此项会在发送前编码失败）。
- 模拟链新增 FStar 退款/中奖独立领取记录、`claimWin` 最小输出校验、`getRoundInfo.userRoundStatus`；新场景 S31（V9 claimWin 最小输出）、S32（FStar 自动领取：未中奖/中奖/超时/未结算/未参与/已领不重复）。

## 2. 每日场次：0 = 0 场；“不限”= 关闭开关

- 新语义（V9 与 FStar 独立、同构）：`DAILY_ENTRY_LIMIT_ENABLED` + `DAILY_ENTRY_LIMIT`；`FSTAR_DAILY_ENTRY_LIMIT_ENABLED` + `FSTAR_DAILY_ENTRY_LIMIT`。
  - 开关**开启**时数值 `0` 就是**当天 0 场（不允许入场）**，不再代表不限；
  - **不限**必须**关闭开关**（`ENABLED=false`，此时数值被忽略）；
  - 旧配置兼容：只有旧 `DAILY_ENTRY_LIMIT > 0` 且没写 `ENABLED` 时仍按“开启该场数”；旧 `0`/缺省 → 关闭（不限）。
  - 单账号覆盖（`wallets.json` 的 `DAILY_ENTRY_LIMIT_ENABLED / DAILY_ENTRY_LIMIT`）：`true` + `0` = 该账号 0 场；`false` = 该账号不限；未设置 = 跟随全局。
- **检查提前到资金/授权之前**：V9 与 FStar 达到上限（含 0 场）时直接跳过：**零交易、零授权、零许可请求**，日志 `全局每日场次限制为 0 场` 等；不再白白发授权交易。
- 场景 S8（五个子场景）、单元测试 `daily-limit.js`（21 项）重写锁定新语义。

## 3. 账号管理：删除单个账号 + 统一走 `wadmin`

- 向导 `[1] 账号管理`：`查看账号` / `添加账号` / **`删除单个账号`** / `清空全部重录` / `单账号每日场次限制`。
- 新增内部子命令 `node core.js wadmin <子命令>`（向导全部经它读写 `wallets.json`，自动解密/加密、原子写入）：
  - `count` / `list`（JSON）/ `list-text` / `check`；
  - `add`：stdin 三行（私钥 / 地址 / 推荐人），统一保存 EIP-55 校验和地址；重复地址 exit 2、私钥与地址不匹配 exit 3、格式/私钥无效 exit 4，并给出具体原因；
  - `del <索引>`（输出被删地址）；`clear`（**不需要解密旧文件**——旧版密码加密忘记密码时也能重录）；`limit <索引> <数字|off|keep>`；
  - `detect-referrer <地址>`、`set-update-token`（stdin，空 = 清除）、`token-status`、`get-update-token`、`encrypt`/`autoencrypt`、`legacy-snipe-count`、`legacy-snipe-clear`。
- **修复“添加账号写入失败”**：v1.10.0 向导的内联脚本直接读 `wallets.json`，遇到加密文件（旧版密码加密或自动加密）就报笼统的“写入失败”。现在统一经 `wadmin add`，回显具体错误；推荐人留空时向导先调 `wadmin detect-referrer` 自动识别。
- 场景 S37 覆盖 `wadmin` 全量 CLI（增删改查、错误码、Token 加密、旧版钱包计数/清空）。

## 4. 免密码自动加密（只加密私钥、钱包地址、GitHub 更新 Token）

- 脚本自动生成/使用运行目录的 `secret.key`（32 字节随机、权限 0600）；**没有任何输入密码的交互**，也不需要 `FTS_WALLET_PASSWORD`。
- `wallets.json` 自动加密（v2：AES-256-GCM + scrypt，私钥**与钱包地址**都在密文里）；`wadmin add/del/limit` 自动解密再加密；旧版明文 `wallets.json` 首次启动/向导保存时自动迁移。
- `config.json` 的 GitHub 更新 Token 保存为 `UPDATE_TOKEN_ENC: "ftssec1:<base64>"`（同一把 `secret.key`；删除明文 `UPDATE_TOKEN`）；界面只显示“已加密保存（不显示）”，输入不回显。
- 旧版 v1 密码加密钱包：设置一次环境变量 `FTS_WALLET_PASSWORD` 启动即自动迁移为自动加密（之后不再需要）；没有旧密码时保持可读性提示，不影响其它功能。
- 新场景 S21（免环境变量自动加密 + v1 旧文件无密码 exit 21 / 有密码迁移 / 迁移后无密码重启）；单元测试 `auto-encrypt.js`（12 项）、`wallet-crypto.js` 重写。

## 5. 验证码：只保留一个开关，自动安装并调用 OCR 求解器

- 设置只剩 `CAPTCHA_AUTO_SOLVE`（默认 `true`，向导 `[6] 网站与自动化` 里一个 开/关），外加既有 `CAPTCHA_MAX_ATTEMPTS=3`、`CAPTCHA_PAUSE_MS=300000`、`CAPTCHA_BACKOFF_MS=1500`；**移除了** `CAPTCHA_MODE` / `CAPTCHA_COMMAND` / `CAPTCHA_EXTERNAL_URL` / `CAPTCHA_MANUAL_TIMEOUT_MS` 等用户配置（向导保存时自动删除旧字段）。
- 开启后遇到官方 `CAPTCHA_REQUIRED` 时由 `src/v9/captcha/auto-solver.mjs` 自动准备求解器到 `<运行目录>/captcha-solver/`：
  - 优先 **ddddocr**（Python）：自动找 python / 用系统包管理器装 python3-pip，国内镜像（清华/阿里 pypi）装到 `captcha-solver/pydeps`，多轮预处理（原图/灰度/二值/反色）投票；
  - Python 不可用则兜底 **tesseract.js**（npm 国内镜像 npmmirror 装到 `captcha-solver/`）；已装好的直接复用，不重复安装；
  - 求解器不可用（`CAPTCHA_SOLVER_UNAVAILABLE`）按验证码失败处理，有界重试后暂停该账号。
- 答案只提交给官方接口，不写日志/状态；临时图片用完即删；连续失败达 `CAPTCHA_MAX_ATTEMPTS` 暂停该账号 `CAPTCHA_PAUSE_MS`；关闭开关时遇到验证码直接暂停（有界）。
- 场景 S29/S30（自动调用自绘 `solver.cjs`：通过 / 连续错误达上限暂停 / 关闭开关不请求求解器）；`v9-engine.test.mjs` 求解器准备/复用/兜底安装单元测试。

## 6. FStar 与 V9 全面统一；站点主域名输入即可自动探测双币合约/市场/许可方式

- **设置统一**：向导里 V9 与 FStar 共用 授权 / 灵活资金 / 每日场次 / 验证码 / 浏览器 / 网站设置；`[3] 子币 FStar` 只剩 `FSTAR_ENABLED`、`FSTAR_ROOMS`、`FSTAR_DAILY_ENTRY_LIMIT_ENABLED`、`FSTAR_DAILY_ENTRY_LIMIT`。
- **站点自动探测**（`SITE_DISCOVERY` 默认 `true`）：只需设置站点主域名或域名下任意页面（如 `https://fatris.fans`、`https://fatris.fans/dapp/game`、`https://fatris.fans/fstar/`），`GAME_URL` 同域派生 `MARKET_URL`、`PERMIT_API_BASE`、`FSTAR_API_BASE`、`FSTAR_GAME_URL`；启动 / `--probe` 时 `discoverSiteConfig` 从页面与 JS bundle 探测：
  - V9 母币队列 / 风控 / entryVerifier / FTS 代币 / 市场合约，以及 FStar 子币队列 / FStar 代币 / FTS / 风控 / entryVerifier（从页面 `VITE_*` 映射提取，缺失时用 ABI 特征兜底识别；扫同域页面、递归 JS chunk 与 SPA 路由）；
  - V9 / FStar 许可 API 路径（`PERMIT_API_BASE` / `FSTAR_API_BASE`，取 bundle 的 `VITE_*_PERMIT_API` 或标准路径字面量）、子币门户（`FSTAR_GAME_URL`）与 `enterQueueWithPermit` 许可方式（V9 4 参数含 referrer / FStar 3 参数 / 旧版 `enterQueue`）；
  - 做链上 `getCode` 校验与同源校验；**只应用到本次运行的内存配置，不写回 `config.json`**；探测失败保留内置/配置值。
- 向导清除旧的 `FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE` / `FSTAR_GAME_URL` 手填字段（高级用户仍可在 `config.json` / 环境变量显式覆盖）；`--probe` 启动时跑轻量探测，`sync-web` 打印探测到的许可方式与被拒绝字段。
- 旧 `WEB_AUTO_SYNC` / `WEB_SYNC_ALLOW_FUNDS_KEYS`（写回文件）保持默认关闭。

## 7. 灵活资金决策覆盖 FTS（打 FStar 缺门票时自动凑 FTS）

- `FLEX_DECISION` + `FLEX_FUND_AGGREGATION` 打开时，FStar 门票（FTS）不足的账号可从富余账号转入差额，保留额 `FLEX_DONOR_KEEP_FTS`（默认 0）；与 USDT / BNB 调拨并列、各自独立节流；转出前按余额与保留额计算可转金额，转出交易走 `ftsToken.transfer`。
- 场景 S33（账号 B 富余 FTS 转给 A，A 完成 FStar 入场，余额核对）；`claims-flex.js` 增补 FTS 用例。

## 8. 授权额度：无限优先，被拒自动回落官网页面金额

- 默认 `APPROVE_MODE=infinite`：能授无限（`MaxUint256`）就一次授满（V9 的 USDT→队列、FStar 的 FTS→队列都如此）；
- 代币/合约拒绝无限授权（`approveRejectInfinite`）→ 自动回落**官网页面金额**（V9 = 恰好 1 场票价；FStar = 官网默认档位 `FSTAR_APPROVE_WEB_ROUNDS`=10 场票价），并记录日志；
- 当前授权非零且预检失败时先 `approve(0)` 再重试（兼容需归零的代币）；旧 `rounds` / `usd` 有限模式保留（受 `APPROVE_MAX_ROUNDS=3` / `APPROVE_MAX_USD=100` 约束）；
- 场景 S1/S7（三子场景）/S27，`approve-guard.js` 重写。

## 9. 同一钱包多浏览器同时登录导致认证失败 — 修复

- 生产实测语义：同一钱包新的 `/challenge` 会让旧挑战失效（旧签名 `/session` → 401 `BAD_LOGIN_SIGNATURE` / `CHALLENGE_EXPIRED`）。现在登录对这类可重试错误**换全新挑战**有限重试（默认最多 4 次，指数退避 + 抖动，日志 `permit_login_retry`）；
- `SESSION_EXPIRED`：自动清会话、重新挑战登录并仅重试一次；
- 同一账号同一通道的并发许可申请在本进程内串行化（`permit` 并发互斥）；
- 网络错误（`PERMIT_NETWORK_ERROR` / `PAGE_FETCH_FAILED`）与竞态错误的日志提示分开，都换新挑战重试；
- 模拟许可 API 升级为生产同款“新挑战覆盖旧挑战”语义，新增竞态/会话过期/延迟注入：S34（并行申请，`peakConcurrentPermits>=2`）、S35（`raceSessions=2` + `expireSessionOnPermit=1` 仍入场成功，`races=2 badLoginSignature=2 sessionExpired=1 permits=1`）。

## 10. V9 与 FStar 同时开场 → 并行处理

- `snipeWithState` 的 tick 用 `await Promise.all([runV9, runFstar])` 并行申请许可与入场（不再是先 V9 跑完再 FStar）；同账号发交易仍由 nonce 互斥串行，互不阻塞；
- 场景 S34 锁定并行度与两通道各自许可/入场。

## 11. 设置向导重排为 7 大分类

- 顶层菜单：`[1] 账号管理`、`[2] 入场与房间`、`[3] 子币 FStar`、`[4] 资金与授权`、`[5] 市场与领取`、`[6] 网站与自动化`、`[7] 手续费/Gas`、`[8] 恢复默认值`、`[9] 保存并退出`；顶部摘要分组显示当前值；GitHub Token 只显示“已加密保存（不显示）”。
- bash 与 PowerShell 两个模板同步重排，菜单/编号/交互一致；支持 `FTS_ALLOW_PIPE_INIT=1` 管道输入（供自动化测试与脚本化配置）；`FTS_WALLET_PASSWORD=''` 不再需要。
- 新增模式测试 M10（bash 管道 `--init`，24 项）与 M11（PowerShell 7 管道 `--init`，22 项）：完整走向导、核对 `config.json` / `wallets.json` / `secret.key` / Token 加密 / `wadmin` 输出 / 无密码提示。

## 12. 旧系统 / 缺 npm 时自动装好 Node、npm 与依赖（主脚本与 update 脚本都有）

- 主脚本（`autofts.sh` / `autofts.ps1`）与 `scripts/update.sh` / `scripts/update.ps1` 在启动前都会检查 Node/npm：Node 无法运行、版本过低（<18）或 npm 缺失时自动修复：
  - **Termux**：`pkg install` nodejs / npm；
  - **Linux**：依次刷新 apt / dnf / yum / pacman / apk / zypper 并安装 nodejs / npm；
  - 仍不可用：从 npmmirror / 清华 / nodejs.org 下载官方 Node 二进制到 `runtime/node`（Windows：`winget` 或 Node zip 解压到 `runtime\node`）；
  - 之后照常安装固定版本 `ethers@6.15.0` / `ws@8.18.0`（`--ignore-scripts`，装完校验版本）。
- 新增 `test/update-mock.js` 用 mock GitHub API 端到端测试 `update.js`、`scripts/update.sh`、`scripts/update.ps1`（Token 解密、`browser_download_url` 404 → API asset 回退、校验和替换、旧明文 Token / 环境变量 / 无 Token 跳过、`update.ps1` 经 pwsh 7 全流程等，共 27 项）；`node-and-install.js` 扩展为 78 项。

## 13. 修复 `1.txt` 报告的两个线上问题

- **添加账号写入失败或异常（账号并未重复）**：根因是 v1.10.0 向导的内联 JS 直接读明文 `wallets.json`，文件一旦是加密格式（旧版密码加密或新自动加密）就会抛错 → 笼统的“写入失败”。现在向导所有增删改统一走 `node core.js wadmin add/del/clear/limit`（自动解密/加密、原子写入、EIP-55 规范化、精确错误码与中文原因）；推荐人留空时先自动检测。
- **推荐人检测异常（显示无关系）**：旧脚本只读 V9 队列 `referrerOfV2`；对在官网用签名绑定过（绑定 API 有记录）但链上尚未写入的账号会误判成“无推荐人”。现在与官网前端一致，三级解析：`V9 队列 referrerOfV2` → `FStar referralAdapter.referrerOf`（同一份链上关系）→ **官网绑定 API** `GET /api/game-stats/bindings/user/<地址>`（仅 `bound:true` 且非零、非自身时采用）；向导添加账号（空推荐人）与运行时 `resolveReferrer` 同样走此顺序。
- 场景 S36（MockSite：V9 链上 > adapter > 绑定 API > 零地址；4 个钱包按关系入场）、S37（`wadmin detect-referrer`）。

## 14. 自动更新兼容 & 升级注意

- `src/update.js`（v1.11.0）与 `scripts/update.sh` / `scripts/update.ps1` 会读取并解密 `config.json` 的 `UPDATE_TOKEN_ENC`（同目录 `secret.key`），仍兼容明文 `UPDATE_TOKEN` 和 `FTS_UPDATE_TOKEN` 环境变量；`FTS_GITHUB_API_BASE` 可指向自建/镜像/测试 API。
- **v1.10.0 → v1.11.0**：v1.10.0 内嵌的更新器已具备私有仓库 API asset 回退，直接 `--update` 即可（旧明文 `UPDATE_TOKEN` 或 `FTS_UPDATE_TOKEN` 对旧更新器仍然有效）；也可以手动下载 v1.11.0 的 `autofts.sh` / `autofts.ps1` 覆盖。升级后首次运行/保存向导时自动迁移：明文钱包 → 自动加密 v2；旧明文 `UPDATE_TOKEN` → `UPDATE_TOKEN_ENC`（向导保存时）；旧验证码字段/旧每日场次数值自动兼容。**备份 `secret.key` 与 `wallets.json` 同等重要**——`secret.key` 丢失后加密的 `wallets.json` 无法解密，只能清空重录（`wadmin clear` 不需要旧密钥）。
- **≤ v1.10.0 的手动覆盖说明**：v1.10.0 起 `--update` 已修复并可用；更旧版本（≤ v1.9.0）仍需手动覆盖一次。不要拷贝旧运行目录的 `core.js` / `probe.js` / `update.js`（启动器每次重写）。
- 扩展附件名称变为 `autofts-extension-1.11.0.zip` / `.crx`；扩展 ID、公钥与 `manifest.key` 不变（固定 `ngpbbjlfpnheagipianioeohabfhgheld`）。
- 完整迁移清单见 [docs/MIGRATION.md](docs/MIGRATION.md)。

## 15. 测试结果（2026-12-21，Windows 开发机，Node v25.2.1）

- `node test/run-all.js`：**22/22 项全部 PASS**（exit 0；含 `update-mock.js` 27 项、`v9-engine.test.mjs` 13/13、`v9-sim-e2e.js` 8/8 场景 47 秒）。
- 模拟链场景 `node test/sim/scenarios.js`：**37 个场景（S1–S37）全部通过：285 项通过 / 0 失败，用时 242 秒**。
- V9/FStar 许可链门禁 `node test/v9-sim-e2e.js`：**8/8 场景通过，73 项断言（47 秒）**。
- 发行脚本模式 `node test/sim/modes.js`：**11 个模式（M1–M11）全部通过：85 项通过 / 0 失败，用时 127 秒**（新增 M10 bash 管道向导 24 项、M11 PowerShell 7 管道向导 22 项）。
- `node --test test/v9-engine.test.mjs`：**13/13 通过**；扩展自身测试 `node --test extension/test/*.test.mjs`：**37/37 通过**；`node test/update-mock.js`：**27/27 通过**。
- 单元测试：`alignment-fatris.js` 105 项、`node-and-install.js` 78 项、`approve-guard.js` 47 个 ✅、`claims-flex.js` 36 项、`daily-limit.js` 21 项、`dep-install.js` 18 项、`auto-encrypt.js` 12 项、`wallet-crypto.js` 20 个 ✅、`web-sync.js` 9 个 ✅、`rate-limits.js` 8 个 ✅、`safety-guards.js` 23 个 ✅、`update-vercmp.js` 24 个 ✅ 等全部通过（本轮修掉了 `rate-limits.js` 暴露的 `validateCfg` 对缺省字段误报问题，改回“缺字段静默补默认值”）。
- 构建：`node build/build-v9.mjs`（`src/v9.js` 148.6 KB）、`node build/build-extension.mjs`（v1.11.0，固定 ID；zip 38,088 B、crx 38,681 B）、`python build/build.py`（`autofts.sh` 561,295 B sha256 `4d184af1…e148`；`autofts.ps1` 586,625 B `df782288…b112`；`update.js` 13,002 B `b3fde3d8…2151`；`SHA256SUMS.txt` 10 条）、`node build/build-extension.mjs --verify`、`bash -n`、`node --check`、PowerShell Parser（`autofts.ps1` / `update.ps1` errors=0）、`sha256sum -c SHA256SUMS.txt` 10/10 OK：**全部通过**。
- 发布后（tag `v1.11.0`，2026-12-21）：GitHub Actions run #41 全部步骤 success（含 22 项回归）；Release v1.11.0 的 11 个附件 state=uploaded 且 digest 与 `dist/` 一致；**真实升级验证**：v1.10.0 脚本 `bash autofts.sh --update`（内嵌旧更新器 + 明文 `UPDATE_TOKEN`）→ `UPDATED 1.11.0 autofts.sh`（`4d184af1…`），v1.11.0 `update.js` → `UPDATED 1.11.0 autofts.ps1`（`df782288…`），`--check --current=1.11.0` → `UP_TO_DATE 1.11.0`（详见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md) 第 7 节）。
- 最终数字与哈希见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)。

## 16. 未验证项（不要当成通过）

- **真实图形验证码的 ddddocr / tesseract.js 识别准确率**：本交付过程没有取得真实 `CAPTCHA_REQUIRED` 图片；只用自绘 `solver.cjs` 验证了自动调用、重试、暂停链路与求解器准备/安装逻辑（注入桩）。
- **真实链上 live 入场与领取交易（V9 / FStar）**：遵守“测试不发真实交易”，未发送；FStar 自动领取、V9 claimWin 最小输出、无限授权等仅在模拟链/单元测试验证。
- **真实 Termux 设备、Windows PowerShell 5.1 交互终端**：未实测（PowerShell 管道向导在 pwsh 7 上通过 M11；5.1 仅 Parser 语法校验）。
- **旧版 v1 密码加密 `wallets.json` 的真实旧文件**：用同格式夹具验证迁移（S21）。
- **真实官网上的 `SITE_DISCOVERY` 全链路**：用本地仿站与单元测试（`web-sync.js`、`node-and-install.js`、真实官网页面未复测）。
- 详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md) 与 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)。

---

# v1.10.0 — 修复 V9 真实入场 ABI（4 参数含 referrer）+ 每日上限 / 不重复申请许可 + V9·FStar 模拟链端到端 + 真实生产许可 POST / 受管浏览器实测

发布日期：2026-12-20。基于 v1.9.0。**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1` 即可；`config.json` / `wallets.json` 不需要改；向导 1–17 项与 [18][19][20]、命令、旧模块都保留。**v1.9.0 用户必须升级**——v1.9.0 的 V9 入场 ABI 写错，真实 V9 live 入场永远发不出去。

## 1. 关键修复：V9 `enterQueueWithPermit` 是 4 参数（含 `address referrer`）

- **根因**：v1.9.0 的 `QUEUE_ABI` 把 V9 的 `enterQueueWithPermit` 误抄成 FStar 的 3 参数签名。V9 与 FStar 的 selector 不同（`0xb4772649` vs `0xbc588157`），`enterQueueWithPermit(room, referrer, permit, signature)` 传给 3 参数 ABI 时 ethers 在编码阶段直接抛错，被 `sendTx` 的 catch 记成“预检失败(不会上链)”——所以 v1.9.0 的 V9 入场从未真正发出过交易。
- **修复**（`src/core.js`）：`QUEUE_ABI` 改为官网 V9 bundle 的真实签名 `function enterQueueWithPermit(uint8 room, address referrer, (address player, uint8 room, uint256 round, uint256 expiry, uint256 nonce) permit, bytes signature)`。FStar 队列保持 3 参数（无 referrer），两者分别定义、不混用。
- **回归锁定**（`test/alignment-fatris.js`）：用 `core.js` 里真实的 `QUEUE_ABI` 文本构造 ethers `Interface`，按官网 `args:[room, referrer, permitTuple, signature]` 编码必须成功且 selector = `0xb4772649`；`FSTAR_QUEUE_ABI` 必须仍是 3 参数 selector `0xbc588157`；并断言源码发送 V9 时实参 4 个、发送 FStar 时实参 3 个。
- **真实链只读核验（2026-12-20，未发交易）**：对 V9 队列 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E` 用 4 参数编码发 `eth_call`，合约返回业务 revert `QueueV9: permit round`（说明 selector 与参数编码被真实合约识别并进入许可校验）；用 3 参数 selector 发同一调用返回 `missing revert data`（不是该合约的函数）。
- **官网 bundle 复核（2026-12-20）**：`/dapp/game` 当前 `/assets/index-BPuZa_S7.js`（sha256 `16566f9b19ea2d2f2c5919f5802c77c8c48b0b39ed3349448629370da489f790`）的 ABI 与调用均为 4 参数；`/fstar/` 当前 `/fstar/assets/index-DOLPdBPg.js`（sha256 `23afc4f5cfa020fce61f424a74817016cc72d3adfca008a2d8bf46cedd41a54f`）的 FStar 入场仍为 3 参数、无 referrer；合约地址未变。

## 2. V9 每日上限 / 业务终态不重复申请许可 / dry-run 演练 / 扩展目录

- **官方每日场次上限（UTC+8 日界）**：与官网前端同一公式 `dailyRoundLimit > 0 && todayRoundsDay === floor((nowSec + 8*3600)/86400) && todayRounds >= dailyRoundLimit`。达上限时直接跳过该房间，**不申请许可、不发授权/入场交易**；`todayRoundsDay` 是昨天（跨日）时不误判为已满。进入抢位区间后会刷新 `roomConfigs` 的动态字段（≤3 秒一次），不再拿 60 秒旧缓存判断“今日是否已满”。
- **业务终态不重复申请许可**：`sendTx` 记录 `inst.lastTxFailure`，`PERMANENT_TX_REVERT_RE`（`already joined / full / capacity / daily round limit / already claimed / not in round / not refunding / not winner / window` 等）命中时视为本轮永久业务拒绝——`snipeWithState` / `snipeFStarWithState` 保留本轮 acted 标记，**不会每个区块都重新 `POST /permit`** 再发一笔注定 revert 的预检；许可过期 / 签名 / 网络 / 超时等失败仍按原逻辑下一块重试。
- **`--dry-run` 演练完整走通**：演练不会真正发送前置 USDT 授权，原先 `estimateGas` 因 allowance=0 失败会跳过 `[DRY-RUN] 将发送 … V9 许可入场`；现在演练仍打印该行（附预检原因）并走完真实许可链（**`--dry-run` 会真实调用许可 API，但不上链、不广播交易**）。
- **扩展目录优先 `dist/extension`**：`extensionDirFor()` / `defaultExtensionDir()` 先找 `<root>/dist/extension`（构建时注入公钥 `key`，固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`），源码 `extension/`（故意无 key，路径派生 ID）只作兜底。
- `src/v9/util.mjs` 遗留的 `VERSION = '2.0.0'` 改为 `1.10.0`；`src/v9/entry.mjs` 版本回落默认改为 `1.10.0`。
- **`--update` 自更新器修复私有仓库下载**：实测旧更新器（v1.7.1～v1.9.0 同款）下载私有仓库 Release 资产时，`browser_download_url`（`github.com/…/releases/download/…`）即使带 PAT 也返回 404 → `ERROR_DOWNLOAD 404`。v1.10.0 的 `src/update.js` 改为：先试 `browser_download_url`（公开仓库直链），失败自动回退 **API asset 端点**（`asset.url` + `Accept: application/octet-stream`，302 到签名 CDN URL），鉴权头改用 `Authorization: Bearer <token>`。**实测**（2026-12-20，本私有仓库真实 Release v1.10.0）：新更新器 `--apply --current=1.9.0` 成功下载 `autofts.sh` 与 `autofts.ps1`，SHA256SUMS 与 GitHub asset digest 双重校验通过并替换文件；v1.10.0 脚本自身 `--update` 输出 `UP_TO_DATE 1.10.0`。**注意**：旧脚本（≤ v1.9.0）里内嵌的是旧更新器，在私有仓库上会 `ERROR_DOWNLOAD 404`——从 v1.8.6 / v1.9.0 升到 v1.10.0 请**手动下载 Release 的 `autofts.sh` / `autofts.ps1` 覆盖一次**（之后即可用 `--update`；公开仓库不受影响）。
- 向导 `[18]` 帮助文案修正 Termux 描述：Termux 下强制无头 Chromium、扩展强制禁用（`pkg install chromium` 自动补装，失败不阻塞，改用 Node 最小请求头），与引擎实际行为一致。

## 3. 模拟链升级到 V9 / FStar 与新增端到端场景（`test/sim/`）

- **`test/sim/mock-chain.js`**：主队列 `ADDR.QUEUE` 切到 V9 `0xABD0…Ec4E`（旧 V8 改名 `QUEUE_V8` 仅保留旧逻辑）；V9 合约实现 `expectedRound / currentRound / roundInfo / roomConfigs(含 todayRoundsDay) / enterQueueWithPermit(4 参数：验签、一次性 nonce、player/room/round/expiry 绑定、容量、每日上限、风控熔断、referrer) / enterQueue(直接 revert "entry permit required") / referrerOfV2 / claim* / formLP / pendingQuotaUsd`；新增 **FStar 队列**（3 参数、FTS 门票精确授权、每日额度、`getRoundInfo / getUserRoundStatus / roundsRemainingToday / effectiveDailyRoundLimit`）、**FTS 代币**、**V9/FStar 风控合约 `circuitTripped()`**。
- **`MockPermitApi`**（同文件）：与真实生产探测一致的 `/api/entry-permit` 与 `/api/fstar-permit` 两套 `challenge → personal_sign → session → permit → captcha/refresh`：一次性挑战（重放签名 → 401 `CHALLENGE_EXPIRED`）、Bearer 会话过期 → 401 `SESSION_EXPIRED`、`BAD_ROOM`、`not_found`、`CAPTCHA_REQUIRED / CAPTCHA_FAILED`（带 `details.imageDataUrl/captchaId/prompt`）、V9 毫秒 / FStar 秒级 `expiresAt`、FStar 刷新必须带 `{room}`、许可签名由世界内模拟后端私钥签发并由模拟合约验签、已用许可再次上链 → revert `permit used`。**不发 429**（与真实约定一致：升级为验证码而非限流）。
- **旧场景 S1–S22 适配 V9**：入场断言改为 V9 `enterQueueWithPermit`（S6/S7/S8/S9/S10/S14/S18/S19/S21）、S15 dry-run 走真实许可链、S16 selftest 断言更新（`基础只读检查通过`、`V9 expectedRound=1`）。旧 V8 模块场景（矿机/组机/买卖/领取/灵活决策/每日上限/节点故障/限流/块风暴/钱包加密等）全部保留。
- **新增场景 S23–S30**（`node test/sim/scenarios.js --only S23` 或 `--v9`）：
  - **S23** V9 许可链端到端：challenge→签名→session→permit→4 参数入场；`permit` 绑定 `player/room/round/nonce`；referrer 来自 `referrerOfV2`；**最小请求头**（无 Origin/Referer/浏览器 UA，只有 content-type 与 Bearer）；日志不含会话 token / 许可签名；入场成功后同轮不再申请许可；同一张许可重放被链上拒绝。
  - **S24** V9 链上业务终态（已入场）：预检命中业务状态后本轮不再重试，后续区块 `permits` 仍为 1。
  - **S25** V9 官方每日上限：当日 100/100 满额时零交易、零许可 API 请求；`todayRoundsDay` 为昨天时跨日不误判、入场成功且链上计数重置为 1。
  - **S26** V9 风控 fail-closed：`circuitTripped=true` 零交易零许可请求；风控读取失败按熔断处理；恢复后自动入场。
  - **S27** FStar 端到端：FTS 精确授权（恰好 3 FTS，非无限）、FStar 许可 API、3 参数无 referrer 入场、FTS 余额 10→7、独立计数落盘。
  - **S28** 双星互不阻塞：FStar 门票不足不挡 V9；V9 许可 API 不可用时 FStar 仍入场。
  - **S29** V9 验证码有界兜底：非 TTY 人工答案文件 → 验证码通过 → 签发许可；答案不写日志、临时文件清理。
  - **S30** V9 验证码连续错误达上限（2 次）→ 暂停该账号；暂停期内后续区块不再请求许可 API，不重复登录。
- **`test/v9-sim-e2e.js`**：顺序运行 S23–S30 的门禁脚本，已接入 `test/run-all.js`（**第 21 项**）。`test/run-all.js` 对本项放宽超时到 420 秒（本地约 50 秒）。
- `test/sim/modes.js` 同步适配 V9：M4 `roomCount=3`、M5 新 selftest 文案、M6 dry-run 走许可、M7 `--run` 走 V9 许可入场；Windows 下 `node_modules` 链接改用 junction（免管理员权限）；M7 的“SIGINT 打印正在退出”断言在 win32 上只验证退出码（Win32 无 POSIX 信号，无法向 bash 投递可捕获的 SIGINT），Linux/macOS 仍要求日志出现。

## 4. 真实环境验证（2026-12-20，直接执行）

| 项目 | 结果 | 说明 |
|---|---|---|
| 真实生产 V9 许可 POST | **通过**：`/challenge {wallet}` → 200 `{wallet, message:"FTS V9.1 许可登录…", expiresAt}`；`/session {wallet, signature}` → 200 `{token, expiresAt(ms)}`；`/permit {room:0}` Bearer → 200 `{permit:{player,room:0,round,expiry,nonce}, signature, signer}` | 一次性随机钱包，只做登录/许可，**不上链**；重放同一登录签名 → 401 `CHALLENGE_EXPIRED`；坏 token → 401 `SESSION_EXPIRED`；`room:999` → 400 `BAD_ROOM`；未过期重复 `/permit` 返回同一张许可 |
| 真实生产 FStar 许可 POST | **通过**：同一流程 `/api/fstar-permit`；消息为 `FStar 入场许可登录…`；`/permit {room:0}` 返回 permit | 同上（一次性随机钱包、不上链）；坏 token 401 `SESSION_EXPIRED`、`room:999` 400 `BAD_ROOM` |
| 真实链只读（V9 / FStar） | **通过**：V9 `circuitTripped=false`、`roomCount=3`、room0 票 10U、`expectedRound` 915→940 推进；FStar `circuitTripped=false`、room0 票 3 FTS、当日 100/100 已满；`enterQueueWithPermit` selector/ABI 见第 1 节 | 时点快照，会变化；**未发送任何真实交易** |
| Chrome for Testing 真实下载/解压/启动 | **通过**：脚本安装器从 `googlechromelabs.github.io` 元数据取 win64 `159.0.8154.112`，下载 208.3 MB zip（约 16.4 秒）到 `browser-cache/`，解压并成功启动无头实例 | 仅 win64 实测；Linux x64 路径未在真实网络复测；Termux `pkg install chromium` 未在真机验证 |
| 真实受管浏览器 + 真实官网页面上下文 | **通过**：无头 CFT 打开真实 `https://fatris.fans/dapp/game` 与 `https://fatris.fans/fstar/`，按账号环境画像（如 `ru-RU/Europe/Moscow`）取得真实 V9 许可（round 940）与真实 FStar 许可（round 240） | 通过页面上下文（Node 最小请求头传输未使用）；耗时约 7.1 秒 / 累计 11.3 秒 |
| 真实浏览器加载扩展（`dist/extension`） | **通过**：`EXTENSION_MODE=auto` 下加载成功，`extension.id = ngpbbjlfpnheagpianioeohabfhgheld`（固定 ID）、`loaded=true`、`degraded=false` | 同一 CFT 浏览器、真实 fatris 页面；`--load-extension` 在 Chrome for Testing 上可用（品牌 Chrome 137+ 可能忽略，见 UNVERIFIED） |
| 真实升级（私有仓库 Release）：修复后的 `update.js` / 外壳 `--update` | **通过**：`--apply --current=1.9.0` 从 v1.10.0 Release 下载 `autofts.sh` 与 `autofts.ps1`（`UPDATED 1.10.0`，SHA256SUMS 与 GitHub digest 校验通过，落盘哈希与 `dist/` 一致）；v1.10.0 脚本 `--update` → `UP_TO_DATE 1.10.0`；旧 v1.9.0 更新器 → `ERROR_DOWNLOAD 404`（本轮已修复） | 私有仓库需要 `FTS_UPDATE_TOKEN` 或 `config.json` 的 `UPDATE_TOKEN`；旧脚本需手动覆盖一次（见第 6 节） |
| 真实 live 链上入场交易（V9 / FStar） | **未执行** | 交付环境没有可用的资金钱包；遵守“测试不发真实交易”。入场链条除链上成交外均已实测/模拟验证 |
| 真实 Termux 设备 / 真实 TokenPocket 原生 / 真实触发的图形验证码与 OCR | **未验证** | 见 `docs/UNVERIFIED.md` |

## 5. 测试结果（2026-12-20，Windows 开发机，Node v25.2.1）

- `node test/run-all.js`：**21/21 项全部 PASS**（旧 19 项 + `v9-engine.test.mjs` + 新增 `v9-sim-e2e.js`）。
- 模拟链场景 `node test/sim/scenarios.js`：**30 个场景（S1–S30）全部通过**（见 `docs/TEST-REPORT.md` 的计数）；耗时约 3 分钟。
- V9/FStar 许可链门禁 `node test/v9-sim-e2e.js`：**8/8 场景通过**（S23–S30，约 45–55 秒）。
- `node test/sim/modes.js`：**9 个模式（M1–M9）全部通过**（约 50 秒）。
- `node --test test/v9-engine.test.mjs`：**6/6 通过**；扩展自身测试 `node --test extension/test/*.test.mjs`：**37/37 通过**；`test/update-vercmp.js` 新增更新器私有仓库回退断言后全部通过。
- **真实升级测试**：用 v1.10.0 的 `update.js` 对真实私有仓库 Release 执行 `--apply --current=1.9.0`，`autofts.sh` 与 `autofts.ps1` 均 `UPDATED 1.10.0` 且落盘 SHA256 与 `dist/` 一致；v1.10.0 外壳 `--update` 输出 `UP_TO_DATE 1.10.0`。
- `node build/build-v9.mjs`、`node build/build-extension.mjs`（v1.10.0，固定 ID，zip 38,087 B / crx 38,680 B）、`python build/build.py`、`node build/build-extension.mjs --verify`、`bash -n dist/autofts.sh`、`node --check src/core.js src/v9.js src/probe.js src/update.js dist/update.js`、PowerShell 5.1 Parser（`dist/autofts.ps1` errors=0）：**全部通过**；`dist/SHA256SUMS.txt` 10/10 条匹配（最终构建与哈希见 `docs/TEST-REPORT.md`）。
- `test/alignment-fatris.js`：新增 V9 4 参数编码断言后全部通过（92 项）。

## 6. 升级注意

- v1.9.0 → v1.10.0：请**手动下载** v1.10.0 Release 的 `autofts.sh` / `autofts.ps1` 覆盖旧脚本一次（旧更新器在本私有仓库上下载 Release 资产会 `ERROR_DOWNLOAD 404`，见第 2 节）；升级到 v1.10.0 后 `--update` 已修复并实测可用。**不要拷贝**旧生成的 `core.js` / `probe.js` / `update.js`（启动器每次会重写）。`config.json` / `wallets.json` 无需修改；`QUEUE_ADDR` 的 V9 默认值不变（旧配置显式写 V8 地址的仍需手动改，见 [docs/MIGRATION.md](docs/MIGRATION.md)）。
- 扩展附件名称随版本变为 `autofts-extension-1.10.0.zip` / `.crx`；扩展 ID、公钥与 `manifest.key` 不变（固定 `ngpbbjlfpnheagpianioeohabfhgheld`）。
- **真实链上 live 入场交易仍未由本项目执行验证**；请只用专用小额钱包按 `--probe → --selftest → --dry-run → --run` 谨慎验证。`--dry-run` 会真实调用许可 API（不上链）。
- 已知限制与未验证项见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)，本轮真实环境记录见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)。

---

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
