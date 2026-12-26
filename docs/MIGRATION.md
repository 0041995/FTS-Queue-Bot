# 迁移指南：v1.8.6 / v1.9.0 / v1.10.0 / v1.11.0 / v1.12.0 / v1.13.0 → v1.14.0

## 0. 从 v1.13.0 升到 v1.14.0（2026-12-26，最短路径）

- **原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；旧 `config.json` / `wallets.json` 自动兼容、无需手工改文件。
- **行为变化（务必先读）**：
  1. **每日限制也标记一天**：达到 V9/FStar 官方每日限制（不只是封号）时钱包标为 `STATUS=daily_limited`，默认到次日 UTC+8 00:00 自动取消（`WALLET_DAILY_LIMIT_MARK=true`、`WALLET_DAILY_LIMIT_TTL_MS=0`）；不会转出/删除资金。不想标记设 `WALLET_DAILY_LIMIT_MARK=false`。
  2. **默认储备 1000 个钱包账号**：`WALLET_RESERVE_COUNT=1000`（不会调用/注资，`ENABLED=false`/`STATUS=reserve`）；首次启动会向 `wallets.json` 生成并加密追加账号，耗时取决于本机随机数速度；保留 `WALLET_RESERVE_REFILL=true` 自动补足。不想储备设 `WALLET_RESERVE_COUNT=0`。
  3. **自动安全清理默认开启**：`WALLET_AUTO_DELETE=true`，只删除链上确认无矿机/无币/已无法参加游戏的生成钱包；列表/储备/矿机保护期内账号永不删除；删除记录写 `logs/alerts.jsonl`。可设 `false`，手动用 `--cleanup --dry-run` → `--cleanup` 或向导 [12]→[4]。
  4. **IP 被封立即换 IP 默认开启**：`IP_ROTATE_ENABLED=true`、`IP_ROTATE_MODE=auto`；没有代理 rotateUrl/VPN 命令时会告警并停用出口，不会默认回退直连（`PROXY_FALLBACK_DIRECT=false`）。要同代理换 IP，在向导 [11]→[3] 编辑代理填 `rotateUrl` 或 [11]→[2] 添加时填写；要 VPN 换 IP，在 [11]→[8] 填 `VPN_ROTATE_COMMAND`。
  5. **矿机保护默认开启**：`MINER_TRACK=true`、`MINER_RELEASE_DAYS=100`；有矿机/保护期内的钱包会被拒绝删除；可在向导 [12]→[5] 调整，或用 `--miners scan` / `--miners list` / `--miners withdraw --select ...` 查看与提前撤仓。
  6. **默认抢位区间放宽**：新默认 `SNIPE_MIN_COUNT=0` / `SNIPE_MAX_COUNT=220`（旧 `config.json` 里的 30/60 会保留原值，想放宽到新默认请在向导 [2]→[2] 修改或删除这两项）。
  7. **新向导入口**：[11] 代理管理（查看/添加/编辑/删除/清空/体检/代理池设置/换 IP 设置/RPC 地域映射）、[12] 矿机与钱包守护（扫描/选择账号提前撤仓/选择账号转出/安全清理/守护设置）；主菜单既有 1–10 编号保持不变。
- **新增命令**：`--cleanup [--dry-run]`、`--miners scan|list|withdraw --select ...|sweep --select ...`、`--proxy-test`；`wadmin proxy-list/proxy-list-text/proxy-add/proxy-edit/proxy-del/proxy-clear`。
- **回滚**：覆盖回 v1.13.0 脚本即可；`wallets.json` 中新增的储备/每日限制/矿机字段对旧版是未知字段但会保留；旧版可能把 `STATUS=reserve` 当普通账号处理，如需严格回滚请先备份并在 v1.13.0 启动前把储备账号移出或设 `WALLET_RESERVE_COUNT=0`。

## 0. 从 v1.12.0 升到 v1.13.0（2026-12-26，最短路径）

- **原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1`；`config.json` / `wallets.json` 自动兼容、无需改文件。
- **行为变化（务必先读）**：
  1. **列表账号 → 资金账户（只出资，不再直接入场）**：v1.12.0 及以前，`wallets.json` 里的账号直接参与入场。v1.13.0 起，没有 `ROLE=game` / `MANAGED=true` / `ORIGIN=auto-created` 的账号一律视为**资金账户（列表账号）**：不再抢单、不组矿机、不参与 FTS 买卖（领取循环仍保留，仅取回该账号自己的退款/空投）。真正的入场由脚本**按可用代理数自动生成并添加的游戏钱包**完成（`ROLE=game`，`FUNDED_BY/SOURCE` = 出资的列表账号）。
     - 没有任何游戏钱包且 `PROXY_POOL` 未配置（直连 P=1）时：会从余额最富的列表账号生成 1 个游戏钱包（`wallets.json` 追加记录，本地随机私钥，不落日志），并下发 `WALLET_FUND_BNB` + `WALLET_FUND_USDT`。
     - 想手动指定"旧账号继续入场"（不推荐）：给该记录加 `"ROLE": "game"`。
  2. **默认开启日终归集**（`SWEEP_ENABLED=true`）：每日 `SWEEP_TIME`（23:55 UTC+8）把游戏钱包的 USDT/FTS/FSTAR + 剩余 BNB 转回 `SWEEP_ACCOUNT`；未配置时自动转回其出资列表账号（`FUNDED_BY/SOURCE` → `WALLET_PARENT_ACCOUNT`）。不想自动归集：`SWEEP_ENABLED=false`。
  3. **默认开启次日重新注资**（`GAME_WALLET_DAILY_REACTIVATE=true`，`GAME_WALLET_FUND_TIME=08:50` UTC+8）：昨日归集的游戏钱包到点由出资资金账户重新下发 `WALLET_FUND_USDT` + `WALLET_FUND_BNB`（+ `WALLET_FUND_FTS`），恢复 `STATUS=active` 后重新入场。
  4. **`PROXY_FALLBACK_DIRECT` 默认 false**：代理失败不再回退本机公网 IP；要旧行为请显式设 `true`。
  5. **`WALLET_AUTO_CREATE` 默认 true，新增 `WALLET_PROVISION=true`**：按可用代理数 × `GAME_WALLETS_PER_PROXY`（默认 1，且 ≤ 每代理容量 C）补齐游戏钱包；`WALLET_PARENT_ACCOUNT` 不再是唯一出资来源（未配置时自动选余额最富的资金账户）。
  6. **默认 `ROOMS=[0,1,2,3]` + `ROOMS_AUTO=true`**：官方 2026-12-23 起主房为 Room 3；启动与每 5 分钟按链上 `roomCount()` 自动纳入新房间。
  7. **FStar 默认地址改为官方新队列**：`FSTAR_QUEUE_ADDR=0xDAaC64BCa20392279530D0f484185ea4E720a744`、`FSTAR_ENTRY_VERIFIER_ADDR=0x8f20Ad9877E696e6637e64C9c6EE02768472307D`。**若你的 `config.json` 显式写了旧值 `0x2DC7…`（v1.12.0 示例配置里的值），请删除该行或改成新地址**——旧队列链上已停用（`enabled=false`、`roundsRemainingToday=0`）。`SITE_DISCOVERY=true` 时启动浅探测也会从官网 `/fstar/` 自动发现新地址并覆盖内存配置（仅当链上 `getCode` 通过）。
- **被封禁钱包的行为变化**：钱包受限判决后只把记录标 `STATUS=quarantined`（**不再删除**，保留私钥与记录），并立即把该钱包剩余资金（先代币后 BNB，预留 gas）转回它的列表账户；记录保持 `quarantined`，重启后不入场、次日不会被重新注资；之后每次日终归集 / `--sweep` / 向导一键转回都会继续把它账上资金转回（但不会把状态改成 `swept`）。若确认误判，可手动把 `wallets.json` 里该记录的 `STATUS` 改回 `active`（若已被归集，需要自己把资金转回该钱包）。
- **归集前 gas 预补**：归集时若某游戏钱包还有代币但 BNB 不足付归集 gas，会先从它的列表账户补 1.5× 所需 gas（`[归集] 预补 gas`），多余部分随 BNB 归集回列表账户。
- **`--init` 向导 [10] 一键转回**：主菜单新增 `[10] 一键转回`，确认后立即执行 `node core.js sweep`，把新建/托管的游戏钱包资金全部转回各自列表账户（等价 `--sweep`）。
- **`WALLET_FUND_BNB` 默认值 0.003 → 0.005**（与 `MIN_BNB_GAS` 对齐，新钱包/重新注资后首场前不必再补一笔 gas）；次日重新注资重试会先读钱包现有余额，只补缺的资产，不重复下发。
- **FStar 许可需浏览器页面上下文**（2026-12-26 真实观测）：`BROWSER_AUTO=false` 时 FStar 许可 API 返回 403 `CLIENT_FORBIDDEN`（已归为 `BUSINESS`，不再当作封禁证据；启动会告警）。请保持默认 `BROWSER_AUTO=true`（受管浏览器）。
- **新文件**：`proxy-bindings.json`（钱包→代理粘性绑定；只含代理 id 与钱包地址，不含凭证/私钥）。旧版本会忽略它。
- **升级后第一次启动会发生什么**：
  1. `[官网对齐]` 打印链上 `roomCount()` 与各房间状态；
  2. `[代理体检]`（配了 `PROXY_POOL` 时）经每个代理 CONNECT 许可 API 同源主机，失败者冷却 5 分钟（不封禁）；
  3. `[亲和]` 恢复/分配 钱包→代理 绑定并绑定同区 RPC 节点；
  4. `[回收注资]` 若昨日有 `STATUS=swept/empty` 的游戏钱包且当前已过 `GAME_WALLET_FUND_TIME` → 由资金账户重新注资；
  5. `[钱包生成]` 若游戏钱包数量 < 目标（可用代理 P × `GAME_WALLETS_PER_PROXY`）→ 生成并下发资金。
- **需要检查的配置**（仅当你在 v1.12.0 的 `config.json` 里显式覆盖过这些值）：`FSTAR_QUEUE_ADDR`、`FSTAR_ENTRY_VERIFIER_ADDR`（旧值）、`ROOMS`（写死 `[0,1,2]` 时会自动并入 3；如不想看某房间可设 `ROOMS_AUTO=false` 后只写需要的房间）、`PROXY_FALLBACK_DIRECT`、`WALLET_AUTO_CREATE`、`SWEEP_ENABLED`、`WALLET_PARENT_ACCOUNT`（可选：指定唯一出资账户）。
- **代理条目**：现在支持 `http/https/socks4/socks4a/socks5/socks5h`，并可在对象里写 `timeoutMs`、`tlsInsecure`、`sni`（或 URL 查询串 `?timeout=…&tlsInsecure=1&sni=…`）；带认证的 SOCKS 代理也可以用了。
- **回滚**：覆盖旧版脚本即可；`wallets.json` 里多出的 `ROLE/FUNDED_BY/SOURCE/REACTIVATED_AT/LAST_FUNDED_BY/QUARANTINE_SWEEP_AT/STATUS=swept|empty|quarantined` 等字段旧版会忽略（但旧版会让所有账号重新入场；`STATUS=quarantined` 的钱包回滚后旧版不认识该状态，回滚前请人工确认）。

---

## 0. 从 v1.11.0 升到 v1.12.0（2026-12-26，最短路径）

- **原地升级，不需要改任何配置或钱包文件**：v1.12.0 新增配置全部有安全默认值 —— **不配置 `PROXY_POOL` 就是直连单出口，行为与 v1.11.0 完全一致**；`WALLET_AUTO_CREATE`、`SWEEP_ENABLED` 默认关闭；`CAPACITY_POLICY` 默认 `warn`；`SILENT_FAIL_DETECT` 默认开启（只多出核验/切换，不改变正常流程）。
- **升级方式（任选其一）**：`--update`（自动装 Node/npm、解密 Token、校验 SHA256）；或从 Releases 下载 `autofts-extension-1.12.0.*` 与 `autofts.sh` / `autofts.ps1` 覆盖旧脚本（**不要拷贝旧运行目录的 `core.js` / `probe.js` / `update.js`**）；扩展使用同一固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`，可在 `chrome://extensions` 用 `dist/extension/` 重新加载或替换 `autofts-extension-1.12.0.crx/.zip`。
- **首次运行自动发生的变化**：
  1. `wallets.json` 现有记录保持原样可读（仍为 `secret.key` 自动加密 v2）；v1.12.0 只在**自动创建新钱包**时追加字段（`SOURCE / ORIGIN / MANAGED / CREATED_AT / REASON / STATUS`），在**归因/归集**时给对应记录写 `STATUS='quarantined' | 'swept' | 'empty'` 与 `QUARANTINE_REASON / QUARANTINED_AT / SWEPT_AT / SWEPT_TRIGGER / SWEPT_TARGET`。旧版本读到这些字段会忽略（可回滚）。
  2. 新文件：`gas-stats.json`（每钱包/每日 gas 统计，`GAS_STATS_FILE` 可改）、`logs/alerts.jsonl`（容量告警 JSON 行）。
  3. **Gas 行为变化**：v1.11.0 在重试（attempt>1）时默认加价 30%；v1.12.0 默认 **`GAS_ACCELERATE=false` → 重试不加价**（更省 gas）。需要旧行为请设 `GAS_ACCELERATE=true`；另外 `GAS_MULT / GAS_MIN_GWEI / GAS_MAX_GWEI` 现在也可以在 `config.json` 里设置（此前只读环境变量）。
  4. 启动日志多出一行 `[v1.12.0] 多代理调度=… | 封禁归因=… | 容量策略=… | 静默失败检测=… | Gas 统计=开 | 自动建钱包=… | 日终归集=…`；`validateCfg` 对新字段做边界校验并给出提示。
- **按需开启（全部可选）**：
  - **多代理调度**：在 `config.json` 写 `PROXY_POOL`，如 `["http://user:pass@1.2.3.4:8080", {"url":"socks5://5.6.7.8:1080","type":"residential","region":"sg"}]`；`PROXY_CAPACITY_C`（默认 6）/ `PROXY_WINDOW_MS`（600000）控制每代理安全容量；有地域需求时用 `RPC_REGION_MAP: {"https://rpc.example/sg": "sg"}` 把 RPC 与代理地域对齐（也可在代理条目里写 `rpcNodes: [...]`）；`PROXY_STRICT=true` 时代理网络失败直接停止本轮（默认 `false` + 降级直连并告警）。
  - **容量策略**：`CAPACITY_POLICY: "warn" | "throttle" | "block"`；`block` 在启动资源不足时 exit 31，确认继续需 `CAPACITY_ACK: true`。`CAPACITY_WINDOW_DEMAND` 可声明一个时间窗内的发证需求（0 = 不启用该项）。
  - **自动创建新钱包**：`WALLET_AUTO_CREATE: true` + `WALLET_PARENT_ACCOUNT: "0x母账户或列表账户"`（必须在 `wallets.json` 中）；`WALLET_FUND_BNB`（默认 0.003）与 `WALLET_FUND_USDT`（默认 10）控制下发的“最小运营资金”。建议先保持关闭，观察 `[归因]` 日志后再启用。
  - **日终归集**：设 `SWEEP_ACCOUNT`（或沿用 `WALLET_PARENT_ACCOUNT`）与 `SWEEP_WHITELIST`；`SWEEP_ENABLED: true` + `SWEEP_TIME`（默认 `23:55` UTC+8）开启每日自动，或手动 `node core.js sweep` / `bash autofts.sh --sweep` / `autofts.ps1 --sweep`。**注意**：只归集 `wallets.json` 中标记为托管的工作钱包（`MANAGED: true`、`ORIGIN: "auto-created"` 或 `SWEEPABLE: true`）；手动录入的普通账号默认不归集 —— 若要让某些手动账号参与归集，请在其记录里加 `"MANAGED": true`（或 `"SWEEPABLE": true`）。**主账户 / 列表账户 / 母账户 / 白名单 / `ROLE=list|parent|main` / `PROTECTED=true` 的记录永远不会被归集**。先用空钱包或小额钱包跑一次 `--sweep` 再启用定时。
  - **静默失败检测**默认开启；如需关闭：`SILENT_FAIL_DETECT: false`（恢复 v1.11.0 行为）；`SILENT_FAIL_COOLDOWN_MS` 默认 60000。
  - **Gas 告警**：`GAS_DAILY_ALERT_BNB`（默认 0.01）或 `GAS_DAILY_ALERT_WEI`、`GAS_SPIKE_FACTOR`（默认 5）。
- **回滚**：用旧版 `autofts.sh` / `autofts.ps1` 覆盖即可；`config.json` 中未知的新键会被旧版忽略；`wallets.json` 仍可被旧版解密读取（除非其中存在 `STATUS=quarantined/swept` 的钱包 —— 旧版不会理解这些状态，回滚前请先人工确认这些钱包的数据）。
- **兼容性**：旧版 `config.json` 不需要任何改动；不再使用的旧字段保持兼容；全部旧命令（`--probe/--init/--selftest/--dry-run/--run/--update/--install/--help`）与新增 `--sweep` 并存。

---


## 0. 从 v1.10.0 升到 v1.11.0（2026-12-21，最短路径）

- **原地升级，不需要改任何配置或钱包文件**：`config.json` / `wallets.json` / `entry-counter.json` / `fstar-entry-counter.json` 原样保留、自动兼容；命令全部保留；向导菜单重排为 7 大分类（见 [RELEASE_NOTES.md](../RELEASE_NOTES.md) 第 11 节）。
- **升级方式（任选其一）**：
  - `--update`：v1.10.0 内嵌的更新器已修复私有仓库下载，直接可用（旧明文 `UPDATE_TOKEN` / 环境变量 `FTS_UPDATE_TOKEN` 对旧更新器仍然有效）；
  - 从 [Releases](https://github.com/0041995/FTS-Queue-Bot/releases/latest) 下载 v1.11.0 的 `autofts.sh` / `autofts.ps1` 覆盖旧脚本。**不要拷贝**旧运行目录的 `core.js` / `probe.js` / `update.js`（启动器每次从内嵌代码重写）。
  - 若系统没有 Node 18+ 或 npm，v1.11.0 的脚本与 `update.sh` / `update.ps1` 会自己装好运行时和 `ethers@6.15.0` / `ws@8.18.0`（Termux `pkg`；Linux apt/dnf/yum/pacman/apk/zypper；官方 Node 二进制到 `runtime/node`；Windows winget / Node zip 到 `runtime\node`）。
- **首次运行自动发生的变化**（全部自动，**没有任何密码提示**）：
  1. 在运行目录生成 `secret.key`（32 字节随机、0600）。**请把它和 `wallets.json` 一起备份**：丢失 `secret.key` 后已加密的 `wallets.json` 无法解密，只能清空重录（`wadmin clear` 不需要旧密钥）。
  2. 明文 `wallets.json` 自动加密为 v2（AES-256-GCM + scrypt，私钥与钱包地址都在密文里）；`wadmin add/del/limit` 自动解密再加密。
  3. 旧版 v1 密码加密 `wallets.json`：设置一次旧密码环境变量 `FTS_WALLET_PASSWORD` 启动即自动迁移为免密码自动加密（之后不再需要该变量）；不设置时不会索要密码，只是读不到账号（退出码 21）并给出提示；忘记旧密码可 `wadmin clear` 后重录。
  4. `config.json` 里的明文 `UPDATE_TOKEN`：运行时更新器仍兼容读取；过一遍向导（保存）时自动迁移为 `UPDATE_TOKEN_ENC: "ftssec1:…"` 并删除明文；界面只显示“已加密保存（不显示）”。
- **配置兼容（旧字段自动映射 / 清理）**：
  - **验证码**：`CAPTCHA_AUTO_SOLVE`（默认 `true`）取代 `CAPTCHA_MODE` 等。老配置没有 `CAPTCHA_AUTO_SOLVE` 时：`CAPTCHA_MODE=disabled` → 关，其余 → 开；向导保存时删除 `CAPTCHA_MODE / CAPTCHA_COMMAND / CAPTCHA_EXTERNAL_URL / CAPTCHA_EXTERNAL_KEY_ENV / CAPTCHA_MANUAL_TIMEOUT_MS / CAPTCHA_API_KEY`。不再需要人工答案文件或外部命令，求解器（ddddocr / tesseract.js）自动安装到 `captcha-solver/`。
  - **每日场次**：新增开关 `DAILY_ENTRY_LIMIT_ENABLED` / `FSTAR_DAILY_ENTRY_LIMIT_ENABLED`。旧配置只有数值 `>0` 且没写 `ENABLED` 时继续按“开启该场数”；旧数值 `0` 或未设置 → 关闭（不限）。**新语义：开关开启时数值 `0` = 当天 0 场；不限必须关闭开关。** 若你要“0 场”请显式开启开关并填 0；想“不限”请关闭开关。单账号覆盖见 `wallets.json` 的 `DAILY_ENTRY_LIMIT_ENABLED / DAILY_ENTRY_LIMIT`（向导 `[1] 账号管理 → 单账号每日场次限制`）。
  - **授权**：`APPROVE_MODE` 未写时运行时默认 `infinite`（能授无限就一次授满 `MaxUint256`，被代币/合约拒绝自动回落官网页面金额）。旧 `APPROVE_ROUNDS` / `APPROVE_USD` 有限模式仍在（受 `APPROVE_MAX_ROUNDS=3` / `APPROVE_MAX_USD=100` 约束），但仅在 `APPROVE_MODE=rounds/usd` 时生效；重跑向导时若旧配置只有这两个字段，向导会按旧字段预选 `rounds`/`usd`（保留原设置），可在 `[4] 资金与授权` 改成 `infinite` 或 `webpage`。新默认 `FSTAR_APPROVE_WEB_ROUNDS=10`。
  - **FStar 站点/合约**：旧 `FSTAR_QUEUE_ADDR` / `FSTAR_API_BASE` / `FSTAR_GAME_URL` 若仍写在 `config.json` 里会被读取；向导保存时清除（改由 `GAME_URL` 站点自动探测与内置默认值）。只需把 `GAME_URL` 设成站点主域名或域名下任意页面；`SITE_DISCOVERY` 默认 `true`（启动/`--probe` 探测双币合约/市场/许可 API 与许可方式，链上 `getCode` 校验后只覆盖本次运行的内存配置，不写回文件）。高级用户仍可在 `config.json` / 环境变量显式覆盖。
  - **旧账号级 `SNIPE_MIN_COUNT / SNIPE_MAX_COUNT / SNIPE_DELAY_MS`**：用 `node core.js wadmin legacy-snipe-clear` 清理（向导保存时会提示并可选统一为全局设置）。
  - 新增默认值：`CLAIM_WIN_SLIPPAGE_BPS=300`、`FLEX_DONOR_KEEP_FTS=0`、`CAPTCHA_BACKOFF_MS=1500`、`SITE_DISCOVERY=true`。
- **行为变化（升级后即生效）**：
  - **FStar 自动领取**（返利 + 空投 / 中奖 claimWin / 超时退款），与 V9 同一套 `CLAIM_WIN` / `CLAIM_INTERVAL_MS` 机制；
  - V9 与 FStar 同时开场时**并行**入场；
  - 每日场次达到上限（含 0 场）在资金/授权之前跳过，**零交易**；
  - 同一钱包在多个浏览器同时登录网页时，许可登录对 `BAD_LOGIN_SIGNATURE` / `CHALLENGE_EXPIRED` 换全新挑战重试（最多 4 次），`SESSION_EXPIRED` 自动重认证一次；
  - 向导 `[1] 账号管理` 增加“删除单个账号”；添加账号发现重复地址会明确提示（不再笼统“写入失败”）；
  - 推荐人检测改为三级：V9 `referrerOfV2` → FStar `referralAdapter.referrerOf` → 官网绑定 API `/api/game-stats/bindings/user/<地址>`。
- **扩展附件**：名称变为 `autofts-extension-1.11.0.zip` / `.crx`；扩展 ID、公钥与 `manifest.key` 不变（固定 `ngpbbjlfpnheagpianioeohabfhgheld`）。
- **仍未验证**：真实图形验证码 OCR 准确率、真实链上 live 入场/领取交易、真实 Termux、PowerShell 5.1 交互向导、真实旧 v1 钱包文件、真实官网 `SITE_DISCOVERY` 全链路。见 [UNVERIFIED.md](UNVERIFIED.md) 与 [TEST-REPORT.md](TEST-REPORT.md)。

---

以下第 0（旧）–7 节保留 v1.9.0 / v1.10.0 的历史迁移说明。

# 迁移指南（历史）：v1.8.6 / v1.9.0 → v1.10.0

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
