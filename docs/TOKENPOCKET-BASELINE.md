# TokenPocket 基线记录（原仓库 v1.11.0 版）

记录日期：2026-12-19（v1.11.0 复核：本文件事实未变，仅版本号更新，2026-12-21）。目标：说明 FTS-Queue-Bot v1.11.0（及 v1.10.0）对「官方前端如何用钱包签名、本脚本如何签名」了解什么、不了解什么。

**最重要的一句话：本脚本不使用 TokenPocket，也不通过 `window.ethereum` 或浏览器钱包签名；它用本地 `wallets.json` 里的私钥在 Node 中做 EIP-191 `personal_sign` 等价的本地签名。** 因此本仓库不需要安装 TokenPocket，也没有 TokenPocket 适配器。下面关于官方前端的 TP 行为仅用于核对「官方挑战消息是怎么被签的」这一兼容性前提，**没有采集真实 TokenPocket 原生 App/扩展的行为**。

> 替身不等于原生：任何本地模拟钱包、注入的 `window.ethereum` 替身、mock 签名服务或测试夹具，都只用于验证本脚本的 EIP-191 签名与许可请求格式，**不是 TokenPocket 原生实测证据**。

## 1. 从官方前端 bundle 静态核对到的 V9 事实（2026-12-19）

依据：线上 `/dapp/game` bundle `/assets/index-D2JFErV4.js`，sha256 `ccf9d549df3741c2007b41277f8bbda482748429b53a8f515d1b4e538efbba23`（抓取时点）。

| 项目 | 观察 | 证据 / 状态 |
|---|---|---|
| 钱包连接器 | 官方前端同时配置 MetaMask、TokenPocket、Trust、WalletConnect 等连接器；TP 通过 `window.ethereum.isTokenPocket` 或 `providers[]` 的 `isTokenPocket` 识别，连接器 id 为 `tokenPocket`，`rdns` 为 `pro.tokenpocket` | 线上 bundle 连接器片段；静态核对 |
| 登录签名调用 | 入场前的 `signMessage` 由连接器的 `signMessageAsync({message})` 触发，最终进入钱包连接器的 `personal_sign` 逻辑 | 线上 bundle `fC` / wagmi 调用链；静态核对 |
| 签名对象 | `/api/entry-permit/challenge` 返回的 `message` 字符串；客户端把签名提交给 `/session`，服务端验签后签发会话与许可。**前端不自行签 permit** | 线上 bundle `gc` / `og` 实现；静态核对 |
| 链 | BSC 56（`chainId=56`；前端 RPC URL 走同源代理或配置节点） | 线上 bundle 配置；静态核对 |
| 与许可链关系 | TP 只负责连接 / 登录签名；许可申请与入场交易由 dapp 代码通过普通 HTTP 与合约写入完成，不依赖 TP 私有许可 API | 线上 bundle `fC` / `Pn` 片段；静态核对 |
| FStar 登录 | FStar 官方门户 `/fstar/` 使用同类 `personal_sign` 登录（`/api/fstar-permit/challenge → /session`）；前端同样用连接器签名 | 官方 `/fstar/` bundle `index-B80kZMwM.js`（1,113,381 B，sha256 `6b4aaf0cfdb4ca987aeb00c9535fdadd10349d6538fc2eda67c9a00a951bd2ef`）；静态核对 |

**结论**：在正常流程下，登录签名是对官方 `/challenge` 返回的 `message` 做 EIP-191 `personal_sign`。官方前端使用的是浏览器钱包 / TokenPocket 的 `personal_sign`；本脚本使用本地私钥做同样的 EIP-191 签名，这是可以互换的密码学操作。**但「真实 TokenPocket 会怎么处理该请求、是否与本地签名端到端等价」没有在真实 TP 上验证。**（本地 EIP-191 签名本身已被真实生产 `/session` 接受，2026-12-20 实测。）

## 2. 官方前端里 TokenPocket 的 EIP-1193 约定（作为背景，非原生实测）

以下是公开的 EIP-1193 通用约定，不代表本仓库调用它们：

| 项目 | 常见约定 | 本仓库是否使用 | 真实 TP 状态 |
|---|---|---|---|
| `eth_chainId` | 返回十六进制链 ID 字符串 | 否（本脚本用 ethers 直连 BSC 节点） | **未采集** |
| `eth_requestAccounts` | 返回账户数组 | 否（地址来自本地 `wallets.json`） | **未采集** |
| `personal_sign` | 常见参数为 `[message, address]` 或 `[hexMessage, address]` | 否；本地用 `ethers` 的 `signMessage(message)`（EIP-191） | 参数顺序 / 消息编码 / 返回包装 **未实测**，可能因 TP 版本而不同 |
| `wallet_switchEthereumChain` | 网络不对时请求切换，错误码 `4902` 表示链未添加 | 否（脚本固定 BSC 56，不做钱包网络切换） | **未采集** |
| 用户取消 / 未授权 | 错误码 `4001` / `4100` 等 | 否 | 真实错误对象 / 弹窗文案 **未采集** |
| 确认延迟、`accountsChanged` / `chainChanged` 时序 | 各钱包实现不同 | 不依赖 | **未采集** |

EIP-1193 本身并不规定 `personal_sign` 的参数顺序；本脚本不调用 TP，所以不受该差异影响。

## 3. 本仓库的实际签名与许可实现

- **本地钱包**：`src/v9/wallet/adapters.mjs` 的 `LocalWalletAdapter` 使用 `wallets.json` 中的私钥在 Node 进程内签名；`signMessage(message)` 等价于 EIP-191 `personal_sign`，并通过恢复地址与账号地址比对（`WALLET_ADDRESS_MISMATCH` / 恢复不一致时拒绝）确保私钥对应该地址。
- **许可客户端**：`src/v9/permit/client.mjs` 的 `EntryPermitClient`（由 `src/v9/entry.mjs` 集成进 `src/v9.js` 并内嵌到单文件脚本）按官方路径申请：`challenge` → 本地签名 → `session` → `permit`；V9 与 FStar 两个通道共用该客户端，只是 `baseUrl` 与 `/captcha/refresh` 请求体不同（FStar 带 `{room}`）。
- **浏览器只做页面上下文请求**：当受管浏览器可用时，许可 HTTP 请求优先通过真实页面 / 扩展的同源上下文发出，由浏览器自然产生 `Origin` / `Referer` / `User-Agent` / `Sec-Fetch-*` 等请求头；脚本只显式设置 `content-type: application/json` 与必要的 `authorization: Bearer ...`。**浏览器不参与私钥签名**，页面不会拿到私钥。
- **不用 TP 也不读取浏览器钱包**：脚本不注入 / 不修改 `window.ethereum`，不调用 `eth_requestAccounts`、`personal_sign` 等钱包方法，不依赖 TP 扩展，不需要 TokenPocket 安装在运行环境里。
- **可逆性与安全**：私钥只在 Node 内存与本地 `wallets.json` 中；签名只随 `session` 请求发送给官方许可接口，不写入日志或状态文件。

## 4. 没有验证的内容（真实 TokenPocket）

本环境**没有安装 TokenPocket 原生 App 或浏览器扩展，也没有采集真实 TP 的行为**。以下均属未验证，不得把本地替身测试当原生证据：

1. 真实 TP 内置浏览器 / 扩展在 `https://fatris.fans/dapp/game` 或 `/fstar/` 上连接、签名时的弹窗文案、确认延迟分布、是否需要二次确认。
2. 真实 TP 的 `personal_sign` 参数顺序、消息编码、返回包装与签名恢复结果。
3. 用户取消、切换网络、切换账户时 TP 返回的真实错误对象与 dapp 受到的 `accountsChanged` / `chainChanged` 时机。
4. TP 是否支持 `wallet_switchEthereumChain` / `wallet_addEthereumChain` 及相关错误。
5. 用真实 TP 签名的挑战提交 `/session` 是否与本地签名端到端等价（理论上都是 EIP-191 对同一 `message` 的签名，但真实 TP 的编码/前缀未实测）。

如需采集，建议只在真机上记录脱敏公开信息（TP 版本、OS、是否弹窗、错误码与文案、耗时；**绝不要记录助记词、私钥、完整签名或会话 token**），并对照本文件更新「真实 TP 状态」。本仓库目前没有 `walletMode=tokenpocket` 这类运行模式，也不计划在未采集真实 TP 前开放 TP 自动签名。

## 5. 对用户意味着什么

- 用本脚本**不需要 TokenPocket**；钱包私钥保存在本地 `wallets.json`（可选 `FTS_WALLET_PASSWORD` 加密）。请用专用小额钱包。
- 如果你平时在官网用 TP 手动玩，本脚本的本地签名与 TP 的 `personal_sign` 目标一致（都是官方挑战消息的 EIP-191 签名），但本交付没有在真实 TP 上做端到端对照验证；不要据此宣称与 TP 原生行为完全一致。
- 只要官方挑战消息格式不变，本地签名应被官方 `/session` 接受——**2026-12-20 已用一次性随机钱包实测：本地 EIP-191 签名被真实生产 V9 与 FStar `/session` 接受并换取 token，随后 `/permit` 成功签发许可（未上链）**，见 [TEST-REPORT.md](TEST-REPORT.md) 第 4.1 节与 [UNVERIFIED.md](UNVERIFIED.md)。真实 TokenPocket 原生行为仍未采集。若官方引入额外签名规范或自定义钱包接口，脚本会停止该次许可申请并记录错误，不会伪造签名。
