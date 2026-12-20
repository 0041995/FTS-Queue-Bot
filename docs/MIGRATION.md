# 迁移指南：v1.8.6 / v1.9.0 → v1.10.0

## 0. 从 v1.9.0 升到 v1.10.0（2026-12-20，最短路径）

- **必须升级**：v1.9.0 的 V9 `enterQueueWithPermit` ABI 少了 `address referrer` 参数（误用 FStar 的 3 参数签名），ethers 编码 4 个实参会抛错，真实 V9 live 入场在 v1.9.0 里永远发不出去；v1.10.0 已修复并加回归断言（详见 [RELEASE_NOTES.md](../RELEASE_NOTES.md) 与 [TEST-REPORT.md](TEST-REPORT.md)）。
- **不需要改任何配置或钱包文件**：`config.json` / `wallets.json` / `entry-counter.json` / `fstar-entry-counter.json` 原样保留；向导、命令、`QUEUE_ADDR` 的 V9 默认值不变。
- **升级方式（先手动覆盖一次）**：从 [Releases](https://github.com/0041995/FTS-Queue-Bot/releases/latest) 下载 v1.10.0 的 `autofts.ps1` / `autofts.sh` 覆盖旧脚本。原因：旧脚本（≤ v1.9.0）内嵌的更新器下载本私有仓库 Release 资产走 `browser_download_url` 会返回 404（`ERROR_DOWNLOAD 404`，实测）；v1.10.0 已把更新器改为回退 API asset 端点并实测能从本私有仓库 Release 下载、校验并替换脚本，所以**升级到 v1.10.0 之后 `--update` 自动升级即可正常使用**。不要拷贝旧运行目录里的 `core.js` / `probe.js` / `update.js`（启动器每次会从内嵌代码重写）。
- **扩展附件**：名称变为 `autofts-extension-1.10.0.zip` / `.crx`；扩展 ID、公钥与 `manifest.key` 不变（固定 `ngpbbjlfpnheagpianioeohabfhgheld`）。如果你把扩展解压在运行目录，优先放到 `dist/extension/`（或重建 v1.10.0 的 `dist/extension/`）——v1.10.0 起自动查找顺序为 `EXTENSION_DIR` → `dist/extension` → `extension`。
- **行为变化**：V9 官方每日场次上限（UTC+8 日界）满额时直接跳过（不再申请许可）；链上业务终态（已入场/已满/每日上限等）本轮不再重复申请许可；`--dry-run` 会打印完整的 `[DRY-RUN] 将发送 … V9 许可入场`（仍会真实调用许可 API，但不上链）。
- **仍未验证**：真实链上 live 入场交易（V9 / FStar）没有发送过；真实 Termux 设备、真实 TokenPocket 原生行为、真实触发的图形验证码 / OCR。见 [UNVERIFIED.md](UNVERIFIED.md)。

---

以下第 1–7 节保留 v1.8.6 → v1.9.0 的完整迁移说明，对从 v1.8.6 直接升到 v1.10.0 同样适用（把文中 v1.9.0 理解为当前 v1.10.0 即可；v1.8.6 的旧 `QUEUE_ADDR` 仍然必须删掉或改成 V9 地址）。

v1.9.0 / v1.10.0 都是**原仓库原地升级**，不是新项目、新 CLI 或新仓库。运行方式仍是 `autofts.sh` / `autofts.ps1` 一个系统脚本，源码、模板、构建脚本与旧五个发行产物、更新脚本都还在；`wallets.json` 的格式与加密方式不变。本文件说明从 v1.8.6 升到当前版本要做什么、哪些不用做，以及哪些旧功能在 V9 上没有验证。

> 依据：2026-12-19 的 v1.9.0 代码与只读核对，2026-12-20 的 v1.10.0 修复与实测。链上/官网状态会变化，具体地址和接口以运行时的 `--probe` / `--selftest` 与官网为准。

## 1. 升级前检查（2 分钟）

1. **停掉正在运行的旧脚本**（Ctrl+C），确认没有进行中的旧入场/领取交易。
2. **备份运行目录**：至少备份 `config.json`、`wallets.json`、`entry-counter.json`（如果有）、`trade-state.json`（如果开启过买卖）和 `logs/`。`wallets.json` 是私钥，备份请只放在可信的本机位置。
3. **检查 `config.json` 里是否显式写了旧 V8 的 `QUEUE_ADDR`**（旧默认 `0xe2E751cF79A5Ce03fED12Abf15acFA7383E296bF`）：
   - 这是 v1.9.0 **唯一必须处理的网络配置**：代码只在 `QUEUE_ADDR` **缺省**时使用新的 V9 默认值；如果旧配置里显式保存了旧地址，**不会自动覆盖**。
   - 处理方式（二选一）：**删除 `QUEUE_ADDR` 字段**（推荐，回落到 V9 默认 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`），或把它**改成 V9 地址**。
   - 同时检查是否用环境变量 `FTS_QUEUE_ADDR` 覆盖过地址：它优先于 `config.json` 与代码默认值，旧值同样要清掉或改成 V9 地址。
   - 其它默认地址没有为了入场而更改：`USDT_ADDR`、`MINER_QUEUE_ADDR`、`MINING_VAULT_ADDR`、`LEGACY_MINING_ADDR`、`MARKET_ADDR` 等仍沿用旧值（`MINER_*` / `MARKET_ADDR` 属于未在 V9 验证的旧模块）。
4. **Node.js 仍要求 18+**。不需要手动安装浏览器：首次走到 V9 / FStar 入场分支时，脚本会按 `BROWSER_*` 自动处理（见第 4 节）。

## 2. 升级方式

两种方式任选其一，效果相同：

- **自动更新**（若旧版 `AUTO_UPDATE=true` 且已在空闲窗口应用，或手动 `--update`）：更新只替换 `autofts.sh` / `autofts.ps1` 本身；`wallets.json`、`config.json`、`logs/`、`browser-cache/`、`extension/` 不动。
- **手动下载 Release**：从 [Releases](https://github.com/0041995/FTS-Queue-Bot/releases/latest) 下载 v1.10.0 的 `autofts.ps1`（Windows）或 `autofts.sh`（Linux / macOS / Termux），覆盖运行目录里的同名脚本。**不需要移动或重写** `wallets.json` / `config.json` / 日志。

不要从旧目录拷 `core.js` / `probe.js` / `update.js` 到新目录：它们是启动器每次运行从内嵌代码重新生成的文件，旧版本会覆盖新版本。可选的扩展产物（`autofts-extension-1.10.0.zip` / `.crx`、`dist/extension/`）不是升级必需，按第 5 节自行决定。

> 升级后旧的 `config.json` 不需要重写；新字段缺失时全部用默认值。想改新设置可以再跑 `--init`，原 1–17 项与旧流程完全没变，菜单末尾新增 [18] / [19] / [20]。

## 3. 旧文件与旧设置怎么处理

| 旧文件 / 旧设置 | v1.9.0+ 的处理 |
|---|---|
| `wallets.json`（明文或 `FTS_WALLET_PASSWORD` 加密） | **原样沿用**。格式与 scrypt + AES-256-GCM 加密方式不变；`FTS_WALLET_PASSWORD` 用法不变。不需要重新导入私钥 |
| `config.json` 中旧字段（`ROOMS`、`SNIPE_*`、`GAS_*`、`APPROVE_*`、`NODE_POOL_*`、`WEB_*`、`MINER_*`、`TRADE_*`、`AUTO_UPDATE` 等） | 保留，读取逻辑与默认值未因入场升级而改变。新字段未写时用默认值 |
| `QUEUE_ADDR`（显式旧 V8 地址） | **不会自动覆盖**。删除该字段，或改成 `0xABD0BBBcaBeBbe6D7E346828d7f7C455cbFeEc4E`；环境变量 `FTS_QUEUE_ADDR` 同样检查 |
| `ROOMS`（V9 房间） | 继续用于 V9；示例配置仍只开 `[0]`，代码默认 `[0,1,2]`。v1.9.0 新增的 `FSTAR_ROOMS` 独立，默认 `[0,1,2]` |
| `entry-counter.json`（V9 每日计数） | V9 的 `DAILY_ENTRY_LIMIT` 计数沿用；FStar 的本地上限 `FSTAR_DAILY_ENTRY_LIMIT`（默认 0 = 不额外限制）使用**单独**的计数，不占 V9 的额度 |
| `trade-state.json` | 旧 FTS 买卖模块的文件，原样保留；该模块未在 V9 上验证 |
| `logs/` | 不动；新增验证码临时目录 `logs/captcha/` 与无 TTY 时的答案投递文件（读完即删） |
| `core.js` / `probe.js` / `update.js`（运行目录生成物） | 不迁移，启动器每次重写 |
| 旧 `QUEUE_ADDR` 相关链上授权 | 升级不会自动撤销任何旧授权。旧工具可能对 V8 队列留有限额授权，建议自行在钱包 / 区块浏览器核对；新的 V9 入场按原有授权逻辑对 V9 队列授权，FStar 对 FStar 队列授权 FTS。**升级本身不发任何链上交易** |

## 4. 首次以新版本启动

推荐顺序与旧版一致：`--probe → --init → --selftest → --dry-run → --run`。

1. **`--probe` / `--selftest`**：只读，不需要私钥、不花钱；不申请许可、不启动浏览器。先确认 V9 合约地址 / ABI 读取正常。
2. **`--init`（可选）**：旧 1–17 项不变；末尾新增：
   - `[18] 浏览器自动化`：`BROWSER_*` 与 `EXTENSION_MODE` / `EXTENSION_DIR`；
   - `[19] 验证码兜底`：`CAPTCHA_MODE` / `CAPTCHA_MAX_ATTEMPTS` / `CAPTCHA_PAUSE_MS` / `CAPTCHA_COMMAND`；
   - `[20] 子币 / FStar（星辰计划）`：`FSTAR_ENABLED` / `FSTAR_ROOMS` / `FSTAR_DAILY_ENTRY_LIMIT` / `FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE`。
   全部新设置有默认值，不跑 `--init` 也能运行；高级项（`PERMIT_API_BASE`、`RISK_CONTROL_ADDR`、`CAPTCHA_BACKOFF_MS`、`CAPTCHA_EXTERNAL_URL`、`FSTAR_*` 地址等）手改 `config.json`。
3. **`--dry-run`**：不上链、不广播交易，但**会真实请求官方许可接口并可能触发验证码**（真实 HTTP），与链上交易是两件事。推荐在交互终端（TTY）里先跑一次，人工验证码可直接输入。
4. **`--run`**：正式运行。首次可能自动准备受管浏览器：
   - Windows / Linux（x64）：若无 `BROWSER_PATH` 与系统 Chrome / Edge / Chromium，且 `BROWSER_AUTO_INSTALL=true`（默认），下载 Chrome for Testing 到脚本目录 `browser-cache/` 并解压（约 150–200 MB，网络耗时）。
   - Termux：尝试 `pkg install -y chromium`；扩展在 Termux 强制禁用。
   - 失败或 `BROWSER_AUTO=false`：告警并降级为 Node 最小请求头继续核心流程（不绕过官方校验）。`BROWSER_AUTO=false` 即完全不使用浏览器。
   - 浏览器 profile 在脚本目录 `browser-profiles/`；不想自动下载可提前设 `BROWSER_PATH`，或设 `BROWSER_AUTO_INSTALL=false`。
5. **FStar**：`FSTAR_ENABLED` 默认 `true`，与 V9 同时启用，共用受管浏览器与验证码设置。如果暂时不想参与 FStar，把 `FSTAR_ENABLED` 改成 `false`（`--init` → [20] 或手改 `config.json`）。FStar 门票用 FTS 支付，需钱包里有足够 FTS 并完成对 FStar 队列的授权；FTS 不足、FStar 熔断、未开场或已满会自动跳过，不影响 V9。
6. **首次真实入场前**：请确认链上 `todayRounds / dailyRoundLimit`、`currentRound / expectedRound`、`circuitTripped` 等时点状态；2026-12-19 的只读快照里 room0 当日额度已是 40/40，快照不代表实时状态。

## 5. 扩展、浏览器缓存与旧功能

### 可选 MV3 扩展

旧仓库没有浏览器扩展，因此**没有旧扩展要迁移**。v1.9.0 的可选扩展只用于同源页面上下文请求与页面状态线索：

- 源码在仓库 `extension/`；发布产物为 `dist/autofts-extension-1.10.0.zip` / `.crx`、`dist/extension/`（固定扩展 ID `ngpbbjlfpnheagpianioeohabfhgheld`）。
- 想用：解压 ZIP（或直接指向 `dist/extension/`），把 `EXTENSION_DIR` 设为解压目录（留空则按 `dist/extension/` → `extension/` 顺序自动查找；优先 `dist/extension/`，因为构建产物带公钥 `key` 得到固定扩展 ID）。不想用：保持 `EXTENSION_MODE=auto` 即可在没有扩展文件时自动降级，或设为 `off` 完全禁用。
- `auto`：找不到扩展 / 加载失败时明确降级为 CDP-only；`on`：要求加载成功，失败会告警/记录、停用本进程受管浏览器并降级 Node 最小请求头（不会假装加载成功）；`off`：禁用。**Termux 无论配置如何强制禁用**。
- 扩展不持私钥、不签名、不广播；但请注意扩展的 MAIN world 页面桥与页面同源，页面脚本理论上能看到传给桥的临时会话 token / 响应体。不放心就用 `EXTENSION_MODE=off`（走真实页面 fetch / Node 最小请求头）。

### 浏览器缓存与 profile

- `browser-cache/`：自动安装的 Chrome for Testing 缓存（带 `current.json` 元数据），可删除后由下次自动安装重建；不想自动安装就设 `BROWSER_AUTO_INSTALL=false` 并使用 `BROWSER_PATH`。
- `browser-profiles/`：每个受管浏览器进程的隔离 profile，可删除后重建；不要在运行时删除。
- 两者都在运行目录（脚本目录），不写系统目录、不会被 `--update` 触碰；也不属于 Release 文件。

### 旧 V8 功能怎么算

- **入场（已迁移）**：V9 默认 `enterQueueWithPermit` 许可入场；FStar 为新增的子币入场。原 V8 `enterQueue` 不再作为入场默认。
- **领奖 / 退票 / 组矿机 / FTS 买卖 / 灵活资金决策**：代码与开关仍在，默认值未变；本次**没有在 V9 上验证**其中依赖 V8 专用地址或 ABI 的部分。不要把它们当“已适配 V9”；涉及资金请先只读确认或暂不启用。`MINER_*`、`MARKET_ADDR` 等旧默认地址也不会因为本次升级自动切到 V9 地址。
- **FStar 的矿机 / 分红 / claim / 推荐绑定**：不在本脚本自动范围，本文不承诺；`[20]` 只配置 FStar **入场**所需的开关、房间、每日本地上限与地址 / API。
- **`wallets.json` / 加密 / 节点池 / 授权上限 / 每日场次限制**：沿用原实现；入场升级没有改变钱包文件格式或加密方式。

## 6. 回退到 v1.8.6

- 停止新版本，把旧 `autofts.sh` / `autofts.ps1` 放回运行目录即可；`wallets.json` 与 `config.json` 格式兼容（旧版会忽略它不认识的新字段）。
- 回退后旧版默认仍走 V8：如果你按第 1 节把 `QUEUE_ADDR` **改成了 V9 地址**，回退时记得把它改回旧 V8 地址或删除（旧版没有 V9 默认值）。如果你选择的是**删除 `QUEUE_ADDR`**，旧版会回落到 V8 默认，可直接用。
- 已经发送的链上授权 / 入场交易不可回滚；FStar 授权与交易也属链上状态，回退脚本不会撤销。
- 新生成的 `browser-cache/`、`browser-profiles/`、`logs/captcha/`、`extension/` 可保留也可删除，旧版不读取。

## 7. 升级检查清单

- [ ] 已停止旧脚本并备份 `wallets.json` / `config.json` / `logs/`
- [ ] `config.json` 没有显式旧 V8 `QUEUE_ADDR`（或已删除 / 改为 V9 地址），环境变量 `FTS_QUEUE_ADDR` 同理
- [ ] 已替换 `autofts.sh` / `autofts.ps1` 为 v1.10.0（或当前版本），未拷贝旧生成的 `core.js`
- [ ] `--probe`、`--selftest` 只读通过（不申请许可、不发交易）
- [ ] 在交互终端跑过 `--dry-run`（知道它会真实请求许可与验证码）
- [ ] 已决定 `BROWSER_AUTO` / `BROWSER_PATH` / `BROWSER_AUTO_INSTALL` 等浏览器策略
- [ ] 已决定是否参与 FStar（`FSTAR_ENABLED`、`FSTAR_ROOMS`、FTS 余额）
- [ ] 知道 V8 专用旧模块未在 V9 上验证，不把它们当 V9 已支持
