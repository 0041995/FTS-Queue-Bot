# v1.12.0 — 多代理智能调度与封禁归因 + 新钱包自动创建与日终归集 + 节点静默失败检测切换 + Gas 节省与统计 + 资源不足提醒

发布日期：2026-12-26。基于 v1.11.0。**原地升级**：`--update` 或覆盖 `autofts.sh` / `autofts.ps1` 即可；旧 `config.json` / `wallets.json` 自动兼容（v1.12.0 新增配置全部有安全默认值：**不配置 `PROXY_POOL` 就是直连单出口，行为与 v1.11.0 完全一致**；自动建钱包 / 日终归集默认关闭）。保持既有架构不变：许可签发链（challenge → personal_sign → session → permit → enterQueueWithPermit）、许可与链上交易解耦、节点池/nonce 管理、验证码回落、安全护栏、三平台脚本、可选 MV3 扩展（固定 ID `ngpbbjlfpnheagpianioeohabfhgheld`）。

> 记号约定：**已验证** = 本地模拟链 / 单元测试 / 本地回环 mock 实际运行通过；**推断/待验证** = 依据官方规则/公开接口形态或常识推断，未在真实环境核对（详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)）。所有测试不访问真实生产许可接口、不发真实链上交易、不花真钱。

## 1. 多代理池与智能调度（`PROXY_POOL`）

- **代理池条目**：`PROXY_POOL` 为数组，元素可以是 `"http://user:pass@host:port"`（也支持 `https://`、`socks5://[user:pass@]host:port`）或对象 `{ url, type: 'residential'|'datacenter', region: 'sg', rpcNodes: ['https://...'] }`；未配置（默认 `[]`）= 直连单出口、不启用代理调度（与旧版行为一致）。无效条目被忽略并告警（日志中代理只显示脱敏 label，**不打印账号密码**）。
- **每代理状态**：可用性、延迟（成功请求的 EWMA）、失败计数、冷却（`PROXY_COOLDOWN_MS`，默认 300s）、封禁（`PROXY_BAN_COOLDOWN_MS`，默认 3600s）、时间窗发证计数、类型、地域。
- **每代理安全容量 C（令牌桶 + 滑动时间窗 + 轮换）**：每个代理在 `PROXY_WINDOW_MS`（默认 600s）内最多签发 `PROXY_CAPACITY_C`（默认 6）张许可；用满后自动换下一个健康代理；全部用满 → 本轮排队等待（日志 `[代理调度] 可用代理时间窗发证容量已满 … 本轮排队等待冷却/轮换，不会在同一 IP 超额发证`），**宁可不入场也不在同一 IP 超额发证**。
- **钱包-代理-RPC 亲和（粘性）**：同一钱包固定走同一代理（重启后按最少绑定/剩余容量重新摊开）；新钱包优先选剩余容量多、绑定钱包少、延迟低的代理。代理对应 RPC 节点通过 `RPC_REGION_MAP`（节点 URL → 地域）与代理 `region`/`rpcNodes` 匹配：同地域优先、无地域约束的节点可用，**绝不把某地域的代理配到明确不同地域的 RPC 上**；代理被封后该亲和解除并迁移钱包。
- **代理传输层**（`src/v9/ops/proxy-transport.mjs`）：HTTP 代理（http 目标用绝对 URI 转发；https 目标用 `CONNECT` + TLS）、HTTPS 代理、SOCKS5（RFC 1928/1929，含用户名密码认证）；带连接/请求超时；所有许可 API 请求（challenge / session / permit / captcha refresh）经代理出口。
- **失败策略**：默认 `PROXY_STRICT=false` + `PROXY_FALLBACK_DIRECT=true`：代理网络失败时告警并降级直连（`proxy_failed_direct_fallback`）；`PROXY_STRICT=true`（或 `PROXY_FALLBACK_DIRECT=false`）→ 直接抛 `PROXY_NETWORK_ERROR` 停止本轮，不泄露直连。**推断/待验证**：真实住宅/机房代理供应商、真实 HTTPS 代理与带认证 SOCKS5 的连通性。
- 相关日志：`[代理池] 已加载 N 个代理(住宅=… 机房=…); 每代理安全容量 C=6/600s; …`、`[代理调度] …`。

## 2. 基于证据的封禁归因（`PROXY_ATTRIBUTION=true`）

只用**可观察证据**下结论；证据不足时**不输出任何封禁结论**（不删钱包、不封代理）：

| 证据 | 归因 | 动作 |
|---|---|---|
| 代理返回 **nginx 裸 403**（HTML/空体、无应用层 error code） | **IP 封禁（高置信度）** | 代理 `banned` 并停用；受影响钱包迁移到新代理 |
| 同一代理上 **≥2 个不同钱包失败**（应用层拒绝/CAPTCHA），且其中至少一个钱包**换到干净代理后成功** | **IP 封禁/限频**（`multi-wallet-failure+recovery-on-clean-proxy`） | 同上 |
| 同一钱包在 **≥2 个干净代理**（该代理上有**其它钱包成功**且未被判 IP 封禁）上仍被应用层拒绝，且之后**没有任何成功记录**，其它钱包在同代理正常 | **钱包封禁/受限（高置信度）** | 旧钱包停用并标记 `quarantined`（保留私钥与资产，待人工处理）；`WALLET_AUTO_CREATE=true` 时自动创建新钱包继续 |
| `CAPTCHA_REQUIRED` / `CAPTCHA_FAILED` | **IP 级频控信号**（不是钱包封禁证据） | 该代理冷却 + 轮换；**绝不因验证码丢弃钱包** |
| 应用层拒绝（非 CAPTCHA / 非 nginx 裸 403） | 证据不足 | 不立即定罪：换一个干净代理复核并记录证据，等归因规则凑齐证据再判 |
| 网络/5xx/瞬态 | 不归因 | 代理失败计数 +1（达到 `maxFailures` 才冷却） |

- 归因窗口 `PROXY_ATTRIBUTION_WINDOW_MS`（默认 900s）；阈值 `PROXY_BAN_MIN_WALLETS`（默认 2）、`PROXY_WALLET_BAN_PROXIES`（默认 2）；同一判决不重复执行。
- 日志：`[归因] IP 封禁(高置信度): 代理 … 返回 nginx 裸 403 → …`、`[归因] IP 封禁/限频(高置信度) → 代理 … 标记 banned 并停用; 原因=…; 证据=[…]; 迁移 N 个受影响钱包到新代理`、`[归因] 钱包封禁/受限(高置信度) → 钱包 … 在 N 个干净代理上被拒且其它钱包在同代理正常; …`、`[归因] CAPTCHA_REQUIRED → IP 级频控信号 … 不判为钱包封禁, 不废弃钱包`。
- **推断/待验证**：fatris 线上真实“应用层拒绝/钱包受限”的 HTTP 状态与响应体**没有公开文档**；模拟链使用的 `403 {"error":"ACCESS_DENIED"}` 与 `403 {"error":"WALLET_REJECTED"}` 是**合成夹具（非 fatris 已验证错误码）**，真实环境下的表现与阈值准确性需要线上观察；`nginx 裸 403` 与 `CAPTCHA_REQUIRED` 的形态来自已确认事实基线。

## 3. 新钱包自动创建 + 最小运营资金（默认关闭）

- `WALLET_AUTO_CREATE=true` 且配置 `WALLET_PARENT_ACCOUNT`（母账户/列表账户地址，必须在已加载钱包列表中）时，钱包受限判决后自动：
  1. 本地生成新钱包（`ethers.Wallet.createRandom()`，**私钥从不落日志**）；
  2. 加密登记进 `wallets.json`：`ADDRESS / PRIVATE_KEY / REFERRER / SOURCE=母账户 / ORIGIN='auto-created' / MANAGED=true / CREATED_AT / REASON / REPLACED / STATUS='active'`；
  3. 从母账户下发**最小运营资金**（`WALLET_AUTO_FUND=true`）：`WALLET_FUND_BNB`（默认 0.003 BNB，仅够 gas）+ `WALLET_FUND_USDT`（默认 10 USDT，仅够一场门票额度），走正常 `sendTxResult`（nonce/gas 预检/确认）；
  4. 新实例立即进入调度（领取/抢单循环 + nonce 自愈 + 代理亲和绑定），下一块按正常流程授权/申请许可/入场。
- 日志：`[新钱包] 已创建并加密登记: 0x… (来源母账户 …; 原因 …); 私钥不落日志`、`[新钱包] 已下发最小运营 BNB gas: …`、`[新钱包] 已下发必要门票资金: …`、`[新钱包] 已进入调度 → 代理 …`。旧钱包资产不动（不在归因时转走）。
- 未开盘/母亲账户余额不足时：下发失败只告警，不会无限重试；`WALLET_AUTO_CREATE=false` 时只告警不建新钱包。

## 4. 日终资金归集（`SWEEP_ENABLED` / `core.js sweep` / `--sweep`）

- **目标账户**：`SWEEP_ACCOUNT`（留空则用 `WALLET_PARENT_ACCOUNT`），须通过白名单/受保护校验；`SWEEP_WHITELIST` 非空时目标必须在白名单内。
- **只归集托管工作钱包**：`wallets.json` 中有私钥且 `MANAGED=true` / `ORIGIN='auto-created'` / `SWEEPABLE=true` 的记录；**主账户 / 列表账户 / 母账户 / 白名单 / `ROLE=list|parent|main` / `PROTECTED=true` 永远受保护、绝不被归集**。普通手动录入的账号（未标记托管）默认不归集。
- **顺序**：先代币（`SWEEP_TOKENS` 默认 `['USDT','FTS','FSTAR']`，按顺序按精确余额全额 `transfer` 到目标），**后原生 BNB**：`金额 = 当前 BNB 余额 − gasLimit(21000) × gasPrice × SWEEP_GAS_RESERVE_PCT%(默认 130%)`（预留 1.3 倍 gas，不把钱包榨干）。
- **灰尘跳过**：`SWEEP_DUST`（如 `{"USDT":"0.0001","FTS":"0.01","FSTAR":"0.01","BNB":"0.0001"}`），余额 ≤ 阈值跳过；低于 gas 成本的代币跳过；余额不够 gas 预留的 BNB 跳过；没有任何可归集资产 → 标记 `empty`。
- **校验与重试**：每笔发送后按回执校验 `status=1` + txHash + 目标余额变化；`maxAttempts=3`，失败先 `failover` 换节点重试，重试前**按 txHash 查回执/tx**：已上链 → 按回执处理（不重发）；在途 → 不重发；查无 → 才重发（防双花）；`status=0` revert 不重发。
- **结果回写**：`wallets.json` 记录 `STATUS='swept'|'empty' / SWEPT_AT / SWEPT_TRIGGER / SWEPT_TARGET`；运行时把该钱包移出活跃调度（`inst.swept=true`，释放代理亲和），资源评估随之重算。
- **触发方式**：`SWEEP_ENABLED=true` 时每日 `SWEEP_TIME`（默认 `23:55` UTC+8，`SWEEP_CHECK_MS` 默认 30s 检查粒度）自动执行；手动：`node core.js sweep`、`bash autofts.sh --sweep`、`powershell -File autofts.ps1 --sweep`。
- 日志：`[归集] 触发=… 目标=… 工作钱包=N 个; 受保护账户(列表/母账户/主账户)=M 个: 其资产永不被归集`、`[归集] USDT 已归集 … → … tx=…`、`[归集] 跳过 FTS: dust`、`[归集] 完成: swept 归集 4 笔[USDT,FTS,FSTAR,BNB], 跳过 0 项; 钱包标记 已归集(swept) 待回收`、`[归集] 结束(触发=manual): 2/2 个钱包成功, 共 4 笔归集(先代币后 BNB, 已预留 gas)`。
- **推断/待验证**：真实链上的归集只做了模拟链验证（未发送真实交易）；真实 BSC 上的 gasLimit 估算（代币 65000 / BNB 21000 固定值）与 gas 预留比例在链上拥堵时是否足够属于推断。

## 5. 节点静默失败检测与切换（`SILENT_FAIL_DETECT=true`）

- **静默失败类型**（`src/v9/ops/silent-failure.mjs`）：`empty-result`（HTTP 200 但 result 为空/`0x`/null）、`malformed-result`（非十六进制/txHash 格式错误）、`rate-limit-as-success`（200 但内容为限流/error 对象）、`receipt-missing`（发交易返回 hash 但查不到回执）、`receipt-status-zero`、`nonce-not-advanced`、`state-stale`（块高/状态读取滞后）、`state-mismatch`、`tx-hash-mismatch`。
- **发出后核验（`verifyTxOnChain`）**：回执 `status=1` + txHash 匹配 + 第二节点按 `eth_getTransactionReceipt` 复核（节点无回执时看第二节点视角的 `eth_getTransactionCount` 是否推进）+ 本节点 `latest` nonce 必须 > 交易 nonce；任一不通过 → 标记节点静默失败、冷却（`SILENT_FAIL_COOLDOWN_MS` 默认 60s）、`mgr.rotate()` 切换，再对账。
- **确认超时对账（`reconcilePendingTx`）**：`tx.wait` 超时 ≠ 失败。先按 `txHash` 查回执 → 查 `latest/pending` nonce → 查 `eth_getTransactionByHash`：
  - `confirmed`（链上已确认，回执被节点隐藏）→ 标记节点静默 + 切换 + 按 txHash 换节点取回执 → 记成功，**绝不重发**；
  - `reverted` → 失败；
  - `dropped`（无回执、nonce 未推进、查无此交易）→ 标记节点静默 + 冷却切换 → **用同一 nonce 重发到备用节点**（`节点静默失败(交易被丢弃) → 已按 txHash 核验链上无此交易，用同 nonce=N 重发到备用节点`）；attempt 2 仍失败则放弃，不会重复广播；
  - `pending` / `unknown` → 不重发（交给 nonce 巡检）。
- **写入后核验与读取交叉核验（`readConsensus`）**：关键读（`expectedRound / roomConfigs / roundInfo / circuitTripped / USDT·FTS 余额与授权 / FStar 同构读取`）在主节点读取后再到第二健康节点复核；不一致时比较两边块高：块高落后的一方标记 `state-stale` + 冷却 + 切换（主节点滞后则 `mgr.rotate()`），采用较新节点结果；块高相同无法归因 → 只告警不封禁。
- **原始 RPC 读**：所有核验读走 `provider.send('eth_getTransactionCount' / 'eth_getTransactionReceipt' / …)`，绕过 ethers v6 的 250ms 同请求缓存，避免“刚广播完读到旧 nonce”造成误判。
- 日志：`[静默失败] 节点 … receipt-missing: sendRaw 返回 hash 但链上无回执且 nonce 未推进(…) → 记失败/降权并冷却 Ns, 切换备用节点`、`[静默失败] 节点 … receipt-missing: tx.wait 超时但链上已确认(nonce 已推进/回执被节点隐藏) → …`、`… 已确认(按 txHash 换节点核验)`、`[静默失败] 节点 … state-stale: expectedRound 与第二节点不一致且块高落后(…) → …`、`已切换节点: …`。
- **注**：ethers v6 会在 `sendTransaction` 内校验节点返回的 hash 与本地签名交易 hash 一致（`the returned hash did not match`），因此模拟链的 `silentDrop` 夹具返回的是**真实 txHash**（但从不广播）以模拟“返回 hash 却丢交易”。

## 6. Gas 节省策略、统计与异常告警

- **不默认加速**：`GAS_ACCELERATE=false`（默认）—— 重试（attempt>1）**不加价**；仅显式 `GAS_ACCELERATE=true` 时重试加价 30%，且仍被 `GAS_MAX_GWEI` 封顶。
- **保守/动态 gasPrice**：`GAS_GWEI=null` 为自动模式：`min(链上 eth_gasPrice × GAS_MULT, GAS_MAX_GWEI)` 且不低于 `GAS_MIN_GWEI`；固定模式 `GAS_GWEI=0.05`（默认）同样受上下限约束。v1.12.0 起 `GAS_MULT / GAS_MIN_GWEI / GAS_MAX_GWEI` 除环境变量外也读取 `config.json`。
- **精确 gasLimit**：只使用外部 RPC `estimateGas`（**不依赖返回 403 的 `/api/v9-rpc`**）：`estimateGas × GAS_LIMIT_BUFFER%`（默认 105%，即 105%）并封顶 `GAS_LIMIT_CAP`（默认 800000）。
- **不重复 approve**：`allowance ≥ 本轮所需` 直接跳过授权（`ensureFunds` 先读 allowance）；`estimateGas` 预检即本地模拟：业务 revert（已入场/已满/每日上限等）→ `预检未通过(业务状态，正常)`，**零广播、不白烧 gas**；`--dry-run` 只打印不上链。
- **每钱包 / 每日 Gas 统计**：`recordTxGas` 把每笔确认成功的交易记入 `GasLedger` 并落盘 `gas-stats.json`（`GAS_STATS_FILE`：`{version, days:{'YYYY-MM-DD'(UTC+8):{wallets:{addr:{txCount,gasUsed,gasWei}}, totalGasUsed, totalWei}}}`）。
- **异常消耗告警**：`GAS_DAILY_ALERT_BNB`（或 `GAS_DAILY_ALERT_WEI`）设日阈值、`GAS_SPIKE_FACTOR`（默认 5）设单笔尖峰倍数 → 触发 `[GAS-ALERT] 异常 gas 消耗(daily-limit-exceeded|spike): 本笔 … BNB, 今日该钱包累计 … BNB/N 笔; …`。
- 归集（sweep）的余额/nonce/回执读取全部走原始 RPC，避免 250ms 缓存导致 `nonce has already been used` 或余额核验读到旧值。

## 7. 资源不足提醒与容量策略（P × C vs W）

- **模型**：`P` = 当前可用代理数（未配置 `PROXY_POOL` 时按直连单出口 P=1）、`C` = 每代理安全容量 `PROXY_CAPACITY_C`（默认 6）、`W` = 活跃钱包数（未隔离/未归集）。`P × C < W`（或配置的 `CAPACITY_WINDOW_DEMAND > P × C` 时间窗发证需求超过容量）→ 触发告警。
- **告警内容**（`[ALERT][CAPACITY] 资源不足: 可用代理 P=…, 活跃钱包 W=…, 每代理安全容量 C=… -> 承载上限 … < 需求 …; 缺口 N 个发证位(需再补 X 个代理 或 减少 Y 个钱包); …风险说明… (触发: startup|proxy-banned|wallet-quarantined|wallet-swept)`）：包含 P / W / C / 缺口 / 建议补充代理数 / 建议减少钱包数 / 继续运行的风险提示；同时追加写入 `logs/alerts.jsonl`（JSON 行：`{ts, type:'capacity', reason, severity, policy, action, P, W, C, gapSlots, gapProxies, suggestAddProxies, suggestReduceWallets, activeLimit, queued, message, …}`）。
- **三种策略 `CAPACITY_POLICY`**：
  - `warn`（默认）：仅告警继续运行；调度器仍按每代理容量 C 排队，不会在同一 IP 超额发证；
  - `throttle`：自动排队节流到容量 —— 只放行前 `P × C` 个钱包，其余排队的钱包日志 `[CAPACITY] 代理容量不足: 该钱包排队等待 (P=… C=… W=…; 策略=throttle)`，容量恢复后 `[CAPACITY] 排队结束，按代理容量放行`；
  - `block`：启动时资源不足 → `[CAPACITY] 资源不足，按策略阻止启动 (CAPACITY_POLICY=block)。…` 并 **exit 31**（零交易/零许可请求）；确需继续设 `CAPACITY_ACK=true`。
- **动态重估**：启动、代理被封（`proxy-banned`）、钱包被隔离（`wallet-quarantined`）、钱包归集（`wallet-swept`）时重新评估；资源恢复充足时输出 `[CAPACITY] 资源恢复充足: P=… W=… C=… 承载=…`。

## 8. 配置项（`config.example.json` 已加入全部默认值）

| 配置 | 默认 | 说明 |
|---|---|---|
| `PROXY_POOL` | `[]` | 代理数组（字符串或 `{url,type,region,rpcNodes}`）；空 = 直连 |
| `PROXY_CAPACITY_C` / `PROXY_WINDOW_MS` | `6` / `600000` | 每代理时间窗安全容量 C 与窗口时长 |
| `PROXY_COOLDOWN_MS` / `PROXY_BAN_COOLDOWN_MS` | `300000` / `3600000` | 代理冷却 / 封禁冷却 |
| `PROXY_STRICT` / `PROXY_FALLBACK_DIRECT` | `false` / `true` | 代理网络失败：严格停止 / 告警后直连回退 |
| `PROXY_ATTRIBUTION` / `PROXY_BAN_MIN_WALLETS` / `PROXY_WALLET_BAN_PROXIES` / `PROXY_ATTRIBUTION_WINDOW_MS` | `true` / `2` / `2` / `900000` | 封禁归因开关、阈值与窗口 |
| `RPC_REGION_MAP` | `{}` | RPC 节点 URL → 地域（与代理 `region`/`rpcNodes` 匹配，不跨地域错配） |
| `CAPACITY_POLICY` / `CAPACITY_WINDOW_DEMAND` / `CAPACITY_ACK` | `'warn'` / `0` / `false` | 资源不足策略（warn/throttle/block）、时间窗需求、block 确认 |
| `WALLET_AUTO_CREATE` / `WALLET_PARENT_ACCOUNT` / `WALLET_AUTO_FUND` / `WALLET_FUND_BNB` / `WALLET_FUND_USDT` | `false` / `''` / `true` / `0.003` / `10` | 自动建钱包与最小运营资金 |
| `SWEEP_ENABLED` / `SWEEP_ACCOUNT` / `SWEEP_WHITELIST` / `SWEEP_TOKENS` / `SWEEP_DUST` / `SWEEP_GAS_RESERVE_PCT` / `SWEEP_TIME` / `SWEEP_CHECK_MS` | `false` / `''` / `[]` / `['USDT','FTS','FSTAR']` / `{...}` / `130` / `'23:55'` / `30000` | 日终归集 |
| `SILENT_FAIL_DETECT` / `SILENT_FAIL_THRESHOLD` / `SILENT_FAIL_COOLDOWN_MS` | `true` / `2` / `60000` | 静默失败检测/阈值/节点冷却 |
| `GAS_ACCELERATE` / `GAS_DAILY_ALERT_BNB`（或 `GAS_DAILY_ALERT_WEI`）/ `GAS_SPIKE_FACTOR` / `GAS_STATS_FILE` | `false` / `0.01` / `5` / `'gas-stats.json'` | Gas 加速、异常告警与统计文件 |
| `GAS_MULT` / `GAS_MIN_GWEI` / `GAS_MAX_GWEI` | `1.25` / `0.01` / `10` | 动态 gas 系数与上下限（现在 `config.json` 与 env 均可设） |

启动摘要新增一行：`[v1.12.0] 多代理调度=… | 封禁归因=… | 容量策略=… | 静默失败检测=… | Gas 统计=开 | 自动建钱包=… | 日终归集=…`。`validateCfg` 对所有新字段做边界校验（越界改默认值并给出提示）。

## 9. 发行 / CI

- 新增根目录 `package.json`（`version=1.12.0`、`scripts.test`、依赖固定版本）；`.gitignore` 不再忽略根 `package.json`。
- 发版工作流新增 **`校验版本一致（VERSION / package.json / extension manifest.json）`** 步骤；扩展产物名改为 `autofts-extension-1.12.0.crx / .zip`；回归清单扩到 **24 项**（新增 `test/ops-modules.test.mjs`、`test/ops-sim-e2e.js`）。
- 模板（`autofts.sh` / `autofts.ps1`）新增 `--sweep` 模式（手动日终归集，执行后退出，不进重启循环）。
- **Release 附件**：`autofts.sh`、`autofts.ps1`、`update.sh`、`update.ps1`、`update.js`、`README.md`（v1.12.0 起随发行版发布并纳入 SHA256SUMS）、`autofts-extension-1.12.0.crx/.zip`、`extension-id.txt/.json`、`extension-public-key.pem`、`SHA256SUMS.txt`（共 12 个附件）。
- 扩展版本号同步为 `1.12.0`（manifest / content / page-bridge / protocol），公钥与固定 ID 不变（`ngpbbjlfpnheagpianioeohabfhgheld`）。

## 10. 测试（全部本地回环，不联网、不花真钱）

- **新增单元/集成测试 `test/ops-modules.test.mjs`（26 项）**：ProxyPool（解析/脱敏/令牌桶/冷却/封禁/快照）、AffinityScheduler（粘性/摊开/地域 RPC 匹配）、BanAttributor 分类与判决（nginx403 / 多钱包+恢复 / 钱包受限 / CAPTCHA 不判钱包）、evaluateCapacity、静默失败分类/Tracker/交叉核验/receipt 校验/对账/注册表、归集安全/规划/执行器（假链注入失败/丢回执/status 0）、Gas 策略/Ledger/告警、HTTP 代理与 SOCKS5（含认证）传输、v9 引擎包 ops 导出。
- **新增模拟链端到端 `test/ops-sim-e2e.js`（S38–S45，8 个场景、92 项断言，约 73 秒）**：
  - S38 多代理调度（2 代理 × C=1 × 5s 窗口：两钱包各走一代理；窗口内第二轮排队不超额；窗口滑过后恢复；请求始终走粘性代理）；
  - S39 IP 封禁归因（A: nginx 裸 403 → banned + 迁移 + 2 钱包入场；B: 应用层 403 同代理 2 钱包失败 + 干净代理恢复 → IP 封禁，无误判钱包）；
  - S40 钱包受限归因（多干净代理仍被拒）→ 旧钱包 quarantined → 自动创建新钱包 + 从母账户下发 0.01 BNB / 20 USDT → 新钱包入场、母账户只扣 20 USDT、旧钱包资产保留、`wadmin list` 5 条；
  - S41 节点静默失败（A: silentDrop 返回真实 hash 但丢弃 → 检测 + 冷却切换 + 同 nonce=0 重发到备用节点，链上仅 1 笔；B: 回执隐藏但已上链 → 按 txHash 换节点核验成功，零重发；C: staleState 节点 expectedRound 滞后 → 交叉核验 + 切换后按 round=1 入场）；
  - S42 Gas 节省（allowance 足够 → 零 approve；动态 gasPrice 被 `GAS_MAX_GWEI=0.5` 封顶；gas-stats.json 落盘；`[GAS-ALERT]`；第二轮预检未通过 → 零广播）；
  - S43 资源不足提醒（throttle：启动告警含 P=1/W=2/C=1/缺口；排队节流只放行 1 个；alerts.jsonl 落盘；代理被封后 P=0 动态重估再告警）；
  - S44 资源不足策略（block → exit 31、零交易零许可；warn → 告警继续、窗口内不超额、窗口滑过后入场）；
  - S45 日终归集 `core.js sweep`（托管 2 钱包：USDT→FTS→FSTAR→BNB 顺序与精确余额；1.3× gas 预留；灰尘跳过并标 empty；非托管/白名单/母账户分文未动且从未发交易；wallets.json 仍可读）。
- **回归**：`node test/run-all.js` → **24/24 项通过**；模拟链场景 S1–S45 全量通过；`node --test extension/test/*.test.mjs` 37/37 通过（版本 1.12.0）。
- **覆盖率**（`node --test --experimental-test-coverage`）：`src/v9/ops/*` 行覆盖 affinity 91.3% / attribution 98.8% / capacity 100% / gas-policy 98.8% / proxy-pool 93.9% / proxy-transport 88.1% / silent-failure 92.3% / sweep 88.6%（均 ≥ 70% 目标）；扩展 background.js 84.5% / protocol.js 100%（all files 93.9% 行、88.4% 分支，≥ 80% 目标）。
- 旧回归测试文件的桩更新（仅补新标识符，不改断言语义）：`approve-guard.js` / `claims-flex.js` 增加 `readConsensus` / `recordTxGas` 桩；`rate-limits.js` 的基线 CFG 补新字段；`alignment-fatris.js` 的 acquirePermit 断言改为“经 `acquirePermitViaOps`（代理闸门+归因）调用 `V9ENGINE.acquirePermit`”；`sendtx-nonce.js` / `node-and-install.js` 适配新函数；`sim/scenarios.js` S34 等待“成功”日志以适配发出后核验带来的延迟；`sim/mock-chain.js` 新增 `MockProxy`、`silentDrop`/`silentHiddenReceipt`/`staleState` 节点画像与 `rejectWallet` 夹具。
- 详见 [docs/TEST-REPORT.md](docs/TEST-REPORT.md)。

## 11. 仍未验证 / 推断项（不要当成通过）

- 真实代理供应商（HTTP/HTTPS/SOCKS5、住宅/机房）的可用性、认证、限速与真实 IP 关联；真实 fatris 线上“应用层拒绝 / 钱包受限”的状态码与响应体（`ACCESS_DENIED` / `WALLET_REJECTED` 为合成夹具）；钱包受限归因阈值在真实环境中的误判/漏判率。
- 真实链上的新钱包自动创建与资金下发、日终归集（未发真实交易；gasLimit 固定值与 1.3× gas 预留是否足够属推断）；真实 BSC 节点静默失败（空结果/丢交易/隐藏回执/状态滞后）的出现频率与切换效果；真实链上 `expectedRound` 交叉核验的节点一致性。
- 真实 `CAPTCHA_REQUIRED` 在代理出口下的触发与冷却表现；真实 Termux / Windows PowerShell 5.1 / Linux 下 `--sweep` 与多代理运行。
- 详见 [docs/UNVERIFIED.md](docs/UNVERIFIED.md)。
