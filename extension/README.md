# Fatris Page Bridge（可选 MV3 扩展，v1.12.0）

Fatris 三端自动化项目的可选浏览器扩展。它只做两件事，且只在
`https://fatris.fans/*`、`http://127.0.0.1/*`、`http://localhost/*` 上生效：

1. **页面状态探测（best-effort）**：用通用候选选择器观察钱包/连接/入场/验证码线索，把**公开、非敏感**的同步状态写入
   `document.documentElement.dataset.fatrisExt`（即 `data-fatris-ext` 属性），同时通知 background。
2. **页面上下文请求辅助**：供系统脚本通过 CDP 调用 `window.__fatrisExt.request()`，把白名单内的同源 POST 交给
   isolated-world content script 用 `fetch` 发出，响应只含 `{ok,status,bodyText}`。

它**不持有私钥、不签名、不广播交易、不管理代理/profile、不读取或保存 token/cookie/验证码答案**，也没有 popup、设置页或任何管理 UI。

---

## 文件

| 文件 | 作用 |
| --- | --- |
| `manifest.json` | MV3 清单，`version: "1.12.0"`，`background.type: "module"`，最小权限 `["storage"]`。**`key` 字段按约定留空（省略）**，由构建脚本注入稳定 RSA 公钥导出的 base64 SPKI `key` 后得到固定 ID。 |
| `page-bridge.js` | `world: "MAIN"`、`run_at: "document_start"`。不访问 `chrome.*`、不直接 `fetch`；校验白名单后经 `window.postMessage` 把请求交给 content，并用随机 id 关联响应。暴露冻结的 `window.__fatrisExt`。 |
| `content.js` | 默认 `world: "ISOLATED"`、`run_at: "document_start"`。消息桥（`event.source === window` + `data.source` 校验）→ 同源 `fetch`；`MutationObserver` + 1s 轮询 + 生命周期事件做状态探测；写 dataset / 广播状态 / `chrome.runtime.sendMessage` 通知 background。 |
| `background.js` | module service worker。只处理 `FATRIS_PAGE_STATE` 与 `GET_STATUS`：白名单清洗后写 `chrome.storage.session`，更新 action badge；无网络请求、无弹窗 UI。 |
| `src/protocol.js` | 无 `chrome.*`/DOM 依赖的纯 ESM 协议与校验函数，Node 单测可直接 import。 |
| `icons/icon{16,32,48,128}.png` | 纯装饰图标（深紫圆角底 + 金色轨道环/菱形），合法 RGBA PNG。 |
| `scripts/generate-icons.mjs` | 零依赖图标生成脚本（Node `zlib`），可重复生成上述 PNG。 |
| `test/*.test.mjs` | `node:test` 单测：protocol / background（mock chrome）/ manifest + PNG 校验。 |

权限边界：`permissions` 仅 `storage`；`host_permissions` 与两个 `content_scripts.matches` 均恰为
`https://fatris.fans/*`、`http://127.0.0.1/*`、`http://localhost/*`。没有 `tabs`、`webRequest`、`cookies`、
`declarativeNetRequest`、`<all_urls>`、`scripting`、`web_accessible_resources` 或 `externally_connectable`。

---

## `window.__fatrisExt` 契约

该属性为 `writable:false, configurable:false, enumerable:false`，对象被 `Object.freeze`。
需要 Chromium ≥ 111（manifest `world` 字段）；页面需刷新后扩展才会注入。

```js
window.__fatrisExt.version // "1.12.0"
window.__fatrisExt.request(path, options?) // -> Promise<{ status, ok, body }>
window.__fatrisExt.getState()               // -> state 对象（同步，非 Promise）
```

通过 CDP 调用示例（`Runtime.evaluate`，`awaitPromise: true`，`returnByValue: true`）：

```js
await window.__fatrisExt.request('/api/entry-permit/session', {
  method: 'POST',                  // 可省略，默认/唯一允许值就是 'POST'
  body: { wallet, signature },     // 省略表示无 body
  token: sessionToken,             // 可选；有才加 Authorization
});
// => { status: 200, ok: true, body: { token: '...', ... } }

window.__fatrisExt.getState();
// => { schemaVersion:1, bestEffort:true, available:true, extensionId:"...", updatedAt:..., path:"/dapp/game", ready:{...}, counts:{...}, captcha:{...} }
```

### `request(path, { method?, body?, token? })`

- **仅允许 8 个精确相对路径（V9 4 条 + FStar 4 条），且仅 `POST`**（`ALLOWED_API_PATHS`；两组 API 都来自 `fatris.fans` 同源，FStar 门户在 `/fstar/`，其许可 API 仍位于根路径 `/api/fstar-permit/...`）：
  - V9（`/api/entry-permit/...`）：
    - `/api/entry-permit/challenge`
    - `/api/entry-permit/session`
    - `/api/entry-permit/permit`
    - `/api/entry-permit/captcha/refresh`
  - FStar（`/api/fstar-permit/...`）：
    - `/api/fstar-permit/challenge`
    - `/api/fstar-permit/session`
    - `/api/fstar-permit/permit`
    - `/api/fstar-permit/captcha/refresh`
- `path` 必须与上表逐字符完全相等。这是 **8 条精确匹配，不是前缀规则**：两个前缀本身（`/api/entry-permit`、`/api/fstar-permit`）以及同前缀下的任何其它路径都不允许；绝对 URL、`//host/...`、带 `?query`/`#hash`、尾部 `/`、`..`、百分号编码、大小写变体、前后空白都会以
  `EXT_DISALLOWED_PATH` 拒绝，且不会发到网络。`method` 只接受省略或 `'POST'`（大小写敏感），否则 `EXT_METHOD_NOT_ALLOWED`。
- `body`：`undefined` 时**不发送 body**；字符串按“已序列化 JSON”原样发送；其它值 `JSON.stringify`（`null` → `"null"`）。
  对象/函数/循环引用等不可序列化值报 `EXT_INVALID_BODY`；UTF-8 超过 256 KiB 报 `EXT_BODY_TOO_LARGE`。
- `token`：可选字符串；省略/`null`/空白等价于无 token。非空时先 `trim()`，content 只额外设置
  `authorization: "Bearer <token>"`。非字符串、超 8192 字符或含控制字符（如 CR/LF/NUL）报 `EXT_INVALID_TOKEN`，错误信息不回显 token。
- 实际 `fetch` 选项仅：
  ```js
  {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'content-type': 'application/json', /* 有 token 时 */ authorization: 'Bearer ...' },
    body, // 仅当提供了 body
  }
  ```
  **脚本绝不手写 `Origin`、`Referer`、`User-Agent`、`Sec-Fetch-*`、`Cookie` 等头**；它们（以及 cookie 罐）完全由浏览器按同源请求自然产生。
  URL 使用校验通过的相对路径原文，不拼接、不重写。
- 响应：content 读取为文本（UTF-8），**仅当不超过 24 KiB = 24576 字节**才回传 `{ok,status,bodyText}`（另带 `source`/`id` 供关联）。
  超限立即取消流并抛 `EXT_RESPONSE_TOO_LARGE`（24576 字节整可接受，24577 字节拒绝）。空响应体 → `body:null`。
- `request` 对**所有 HTTP 响应**（包括 4xx/5xx）都 resolve 为 `{ status:number, ok:boolean, body:any }`：
  `ok === response.ok`；`body` 为 `bodyText` 的 `JSON.parse` 结果；`JSON.parse` 失败时保留原始文本字符串（便于读取 502 等纯文本错误页）。
  网络失败、超时、超限、桥校验失败等才 reject。
- reject 的 `Error`：`name === 'FatrisBridgeError'`，带 `.code`，`message` 为固定英文短语（不回显 token/body/响应体）。

| `error.code` | 含义 |
| --- | --- |
| `EXT_DISALLOWED_PATH` | 路径不在 4 项精确白名单 |
| `EXT_METHOD_NOT_ALLOWED` | method 不是 `POST` |
| `EXT_INVALID_TOKEN` | token 类型/长度/控制字符非法 |
| `EXT_INVALID_BODY` / `EXT_BODY_TOO_LARGE` | body 不可 JSON 序列化 / 超过 256 KiB |
| `EXT_INVALID_REQUEST` | options 不是对象等桥输入非法 |
| `EXT_TIMEOUT` | 20 秒（`REQUEST_TIMEOUT_MS = 20000`）内未收到关联响应 |
| `EXT_NETWORK_ERROR` | `fetch` 抛错（离线、被拦截等） |
| `EXT_RESPONSE_TOO_LARGE` | 响应体按 UTF-8 字节超过 24576 |
| `EXT_RESPONSE_READ_ERROR` | 读响应体失败 |
| `EXT_BRIDGE_ERROR` / `EXT_INTERNAL_ERROR` | 消息桥异常 / 未预期内部错误 |

- 跨窗口消息：page-bridge 只处理 `event.source === window` 且 `data.source === 'fatris-ext:response'` 的消息，按随机 `id`
  （`crypto.randomUUID()` 优先，16 字节随机 hex 兜底）与 pending 表匹配并清理定时器。content 只处理
  `event.source === window` 且 `data.source === 'fatris-ext:request'` 的消息，并再次校验 id、路径、method、token、body 类型与长度。
- 并发请求各自独立关联；超时后迟到的响应被忽略，后续请求不受影响。

### `getState()`

同步返回公开状态对象：优先 `JSON.parse(document.documentElement.dataset.fatrisExt)`；dataset 缺失/损坏时回退到
content 最近一次 `window.postMessage({source:'fatris-ext:state', state})` 广播；两者都没有时返回同结构的兜底对象
（`available:false, extensionId:null, updatedAt:0`，其余布尔为 false、计数为 0）。

---

## `data-fatris-ext` / 状态 schema

`content.js` 在**状态发生变化**（或 dataset 被移除/篡改）时写入 `data-fatris-ext`（`dataset.fatrisExt`）为 JSON 字符串；未变化时只修复 dataset，不重复通知 background。节选示例：

```json
{
  "schemaVersion": 1,
  "bestEffort": true,
  "available": true,
  "extensionId": "abcdefghijklmnopabcdefghijklmnop",
  "updatedAt": 1797650000000,
  "path": "/dapp/game",
  "ready": { "walletButton": true, "connectButton": true, "entryButton": true, "captchaPrompt": false },
  "counts": { "buttons": 5, "links": 2, "inputs": 2, "roleButtons": 1, "textareas": 1, "canvases": 1, "images": 1, "dialogs": 0, "forms": 1 },
  "captcha": { "detected": false, "textHint": false, "inputPresent": false, "promptPresent": false }
}
```

| 字段 | 说明 |
| --- | --- |
| `schemaVersion` | 固定 `1` |
| `bestEffort` | 固定 `true`：选择器是启发式候选，不保证与真实页面完全对齐 |
| `available` | content 发布的正常状态为 `true`；仅 page-bridge 兜底对象为 `false` |
| `extensionId` | content 的 `chrome.runtime.id`；不可用时 `null`（公开标识，非密钥） |
| `updatedAt` | 最近一次状态发生变化的 Unix 毫秒时间；状态不变时不刷新 |
| `path` | 仅 `location.pathname`（最多 512 字符），不含 query/hash，防止把 URL 里的凭证写入 dataset |
| `ready.walletButton` | `READY_SELECTORS.walletButton` 任一候选命中**可见**元素：`data-testid`/`aria-label`/`title` 含 wallet/account/钱包/账户，`id` 含 wallet/account，`class` 含 wallet，含 RainbowKit `rk-account-button` 等 |
| `ready.connectButton` | 候选含 `data-testid*="connect"`、`aria-label/title/id/class*="connect"`、`连接钱包`/`连接`、`rk-connect-button` 等 |
| `ready.entryButton` | 候选含 `data-testid*="entry|enter|join|start|play"`、`aria-label/title` 含 进入/开始/入场/参与 或 enter/entry/join/start/play、对应 `id`/`class`（仅 entry/join 等低误报词）等 |
| `ready.captchaPrompt` | `captchaPrompt` 候选命中可见元素：`input[name/id*=captcha]`、placeholder/aria-label 含验证码/captcha、`[data-testid/id/class*=captcha]`、src/alt/title 含 captcha 的 iframe/img、`人机验证`/`安全验证` 等 |
| `counts.buttons` | `button` 数量 |
| `counts.links` | `a` 数量 |
| `counts.inputs` | `input` 数量 |
| `counts.roleButtons` | `[role="button"]` 数量 |
| `counts.textareas` | `textarea` 数量 |
| `counts.canvases` | `canvas` 数量 |
| `counts.images` | `img` 数量 |
| `counts.dialogs` | `dialog, [role="dialog"], [aria-modal="true"]` 数量 |
| `counts.forms` | `form` 数量 |
| `captcha.textHint` | `document.body.innerText`（最多扫描前 500000 字符；无 innerText 时退回 textContent）含 `验证码` 或 `captcha`（忽略大小写） |
| `captcha.inputPresent` | DOM 中存在 `input[name*="captcha" i]`（不要求可见，作为线索） |
| `captcha.promptPresent` | 等同 `ready.captchaPrompt`（可见候选命中） |
| `captcha.detected` | `textHint || inputPresent || promptPresent` |

- 候选列表位于 `content.js` 顶部的 `READY_SELECTORS`（每个类别一个可扩展数组）和 `COUNT_SELECTORS`；改版后可在此追加。
- `ready.*` 的“可见”= 元素存在布局盒（`getClientRects().length > 0`）、未设 `hidden`/`aria-hidden="true"` 祖先、
  computed `display !== none`、`visibility` 非 hidden/collapse、`opacity !== "0"`。`counts` 是**原始 DOM 计数（含隐藏/模板节点）**，不做可见性过滤。
- dataset 中只有上述布尔、计数、枚举、路径与公开 ID；**绝不包含** token、cookie、验证码答案、请求/响应体、页面原始文本或 headers。
- 探测触发：初始执行、`MutationObserver`（childList/characterData 及 class/style/hidden/disabled/name/role/href/src/alt/aria-label/title/placeholder 等属性；刻意不监听 `data-fatris-ext` 以免自激）150ms 防抖、`DOMContentLoaded`、`load`、`popstate`、`hashchange`，外加 1s 周期兜底（覆盖 SPA 路径变化/可见性变化）。

---

## Background（`background.js`）

仅注册 `chrome.runtime.onMessage` 与 `onInstalled`。无 `chrome` 时模块可被 Node 安全 import；所有使用点都有防护。

- `{ type: 'FATRIS_PAGE_STATE', state }`（来自本扩展 content）：
  - `sanitizeStatusForStorage(state)` 按白名单重建对象（仅 `schemaVersion, bestEffort, available, extensionId, updatedAt, receivedAt, path, ready, counts, captcha`；
    `ready`/`counts`/`captcha` 重新按固定键取值并夹取范围；`receivedAt` 由 background 打点）。任何 `token/cookie/answer/headers/bodyText/...` 字段在落库前被结构性丢弃。
  - 覆盖写 `chrome.storage.session` 的键 **`fatrisPageStatus`**（不是 local/sync，不落盘；浏览器/扩展重启即清空）。
  - 更新 action badge（无 popup）：`captcha.detected` → `CAP` 琥珀；否则 `ready.entryButton` → `GO` 绿；否则 `ready.walletButton || ready.connectButton` → `WAL` 蓝；否则空。
  - 返回 `{ok:true}`；`state` 非对象/数组时返回 `{ok:false,error:'INVALID_STATE'}` 且不写存储、不改 badge。
  - 仅接受 `sender.id === chrome.runtime.id`（或直接调用时 sender / `sender.id` 缺省）；其它 sender 与未知消息类型忽略。
- `{ type: 'GET_STATUS' }` → `{ ok:true, version:'1.12.0', status }`。`status` 为从 `chrome.storage.session` 读出并再次清洗的公开状态（无记录时为 `null`）。
- 生命周期：`onInstalled` 时清空 badge。
- background **不发起任何网络请求**，不做签名/广播/密钥/代理/profile 操作。

---

## `src/protocol.js` 导出

常量：`EXTENSION_VERSION`、`EXT_REQUEST_SOURCE`、`EXT_RESPONSE_SOURCE`、`EXT_STATE_SOURCE`、
`FATRIS_PAGE_STATE_MESSAGE`、`FATRIS_GET_STATUS_MESSAGE`、`STATUS_STORAGE_KEY`、`ALLOWED_API_METHOD`、
`ALLOWED_API_PATHS`（冻结数组）、`MAX_RESPONSE_BYTES`（24576）、`MAX_REQUEST_BODY_BYTES`、`MAX_TOKEN_LENGTH`、
`REQUEST_TIMEOUT_MS`、`STATUS_SCHEMA_VERSION`、`STATUS_COUNT_KEYS`、`STATUS_READY_KEYS`、`STATUS_CAPTCHA_KEYS`。

纯函数：

- `isAllowedApiPath(path)`：严格 `===` 白名单。
- `normalizeToken(token)`：`undefined/null`/空白 → `''`；校验类型/长度/控制字符并 `trim()`；否则抛 `TypeError`（不回显 token）。
- `serializeRequestBody(body)`：`undefined` → `undefined`；字符串原样；其它 `JSON.stringify`；不可序列化抛 `TypeError`。
- `utf8ByteLength(text)`：手写 UTF-8 字节计数（支持代理对/孤立代理，与 Node `Buffer.byteLength` 一致）。
- `buildFetchHeaders(token)`：仅返回 `{'content-type':'application/json'}`，有非空 token 才加 `authorization: 'Bearer ...'`。
- `buildFetchInit({ body?, token?, method? })`：只产出 `{method:'POST', credentials:'same-origin', headers, body?}`；忽略调用方传入的任何 headers/credentials/referrer；
  `method` 仅允许缺省或 `'POST'`。
- `sanitizeStatusForStorage(state, now?)`：白名单清洗、布尔严格 `=== true`、计数取整并夹取 `[0, 1000000]`、路径净化（去 query/hash、拒绝绝对/`//`/反斜杠/控制字符）、
  `extensionId` 仅接受 `[A-Za-z0-9_-]{1,128}`、`captcha.detected` 由三个线索布尔推导并添加 `receivedAt`。始终返回新对象。

ESM 可直接 `import` 该文件；`background.js` 通过 `./src/protocol.js` 导入。两个 content script 是 classic script，无法直接 import，
因此在各自文件内保留与 protocol 同步的小段常量和校验（白名单、长度、UTF-8、token 校验）；修改协议时需同步 3 处。
`protocol.js` 不作为 `web_accessible_resource` 暴露给页面。

---

## 自检与测试

```powershell
# 在 FTS-Queue-Bot 目录
node --check extension/page-bridge.js
node --check extension/content.js
node --check extension/background.js
node --check extension/src/protocol.js
node --check extension/scripts/generate-icons.mjs
node -e "const m=JSON.parse(require('fs').readFileSync('extension/manifest.json','utf8')); if(m.version!=='1.12.0') process.exit(1); console.log(m.version)"

node --test extension/test/protocol.test.mjs extension/test/background.test.mjs extension/test/manifest.test.mjs
node extension/scripts/generate-icons.mjs   # 可选：重新生成图标
```

单测覆盖：白名单精确匹配/各类绕过拒绝、headers 白名单、`buildFetchInit` 不泄漏浏览器头、UTF-8 边界、清洗器剥离敏感字段/夹取数值、
background 的存储仅含白名单键与 badge 优先级、manifest 权限/脚本 world/版本/无 key、PNG 签名/CRC/IHDR/解压长度。

## 构建固定 ID 的 1.12.0 产物（`build-extension.mjs`）

构建脚本独立于系统脚本（不 import `src/core.js`，也不依赖 fatris-tri 目录），只依赖 Node 20+ 与 `fflate@0.8.2`：

```powershell
# 在 FTS-Queue-Bot 目录；本仓库没有提交 package.json / node_modules
npm install --prefix . fflate@0.8.2 --no-save --ignore-scripts   # 必须带 --prefix .，否则无 package.json 时 npm 会装到上级目录
node build/build-extension.mjs            # 需要本地签名私钥 build/extension-key.pem（不入库）
node build/build-extension.mjs --verify   # 只校验已生成的 dist 产物，不需要私钥
```

构建读取根目录 `VERSION`（当前 `1.12.0`），校验源 `manifest.json` 版本与之一致，复制运行时文件到 `dist/extension/`
（不含 `test/`、`scripts/`、任何 `.pem`/私钥/钱包文件），注入 RSA 公钥 `key`，并以固定时间戳生成确定性的
`dist/autofts-extension-1.12.0.zip` 和 CRX3 `dist/autofts-extension-1.12.0.crx`；同时写出
`dist/extension-id.txt`、`dist/extension-id.json`、`dist/extension-public-key.pem`。
固定扩展 ID 为 `ngpbbjlfpnheagpianioeohabfhgheld`，由 `build/extension-id.lock.json` 锁定；换钥会导致构建失败。

签名私钥只允许位于本地 `build/extension-key.pem`（已被 `.gitignore` 忽略），或由 CI Secret 通过环境变量
`FTS_EXTENSION_KEY_PEM`（兼容 `FATRIS_EXTENSION_KEY_PEM`，`\n` 会还原为换行）注入，绝不写入 `dist/`、ZIP/CRX 或仓库。
构建结束前会自校验 CRX3 RSA-SHA256 签名、`crx_id`、ZIP 内 manifest 的 `version`/`key`、ZIP 文件集与固定 ID；
`--verify` 可在没有私钥的机器上对已提交的 dist 产物做同样的校验和 ZIP 确定性重建比对。

---

## 已知限制与未验证点（请务必阅读）

1. **真实 `/dapp/game` 未做端到端验证**：候选选择器是基于旧版公开 bundle（React/RainbowKit 及自定义按钮）和常见命名的启发式猜测，
   未在登录后的真实页面结构上校准。`ready.*` 为 `true` 只代表“某个候选命中可见元素”，不保证就是业务目标按钮；漏报/误报都可能发生，必要时在 `READY_SELECTORS` 增补。
2. **原生 `window.prompt` 验证码不可见**：据公开旧版 `/dapp/game` bundle，图形验证码通过 `window.prompt(...)` 展示；原生 JS 对话框不进入 DOM，
   因此本扩展的 `captchaPrompt`/`textHint` 不会检测到它，需由系统脚本/CDP 的 dialog 处理路径负责。`captcha.detected` 只是线索，不代表已完成验证。
3. **MAIN world 不是安全沙箱**：`window.__fatrisExt` 与 `postMessage` 消息对页面脚本可见、可拦截/篡改。`token` 进入主世界请求参数，请求/响应
   （含 `bodyText`，其中可能有 session token 或验证码图片数据）会经过 `window.postMessage`，同页面脚本可监听（实测页面自己的 `message`
   监听器能收到请求/响应/状态消息）。不要在不信任的页面运行扩展；它只应作为自动化的同源传输辅助，不构成对恶意页面的隔离边界。
   本扩展自身不把 token/答案写日志、dataset、storage 或磁盘。
4. **没有重试、没有自动 token 刷新、没有验证码识别/求解、没有点击/填表动作**：这些属于系统脚本侧；`request` 仅做白名单传输。
5. **不校验响应 `Content-Type`**：响应一律作为文本解析，非 JSON 时以原始字符串返回；调用方需根据 `status/ok/body` 自行判断。
6. **ID 固定依赖构建注入**：本目录的 `manifest.json` 没有 `key`（空 key 会被 Chrome 判无效），因此直接“加载已解压扩展”得到的 ID 由本机路径派生、不固定；
   运行 `node build/build-extension.mjs` 写入公钥 `key` 后 ID 才固定（见下文“构建固定 ID 的 1.12.0 产物”）。扩展中从未包含私钥。建议在目标 Chromium ≥ 111/Chrome 版本上重新加载验证一次；
   本交付在无头 Edge 157（Chromium 内核）上完成过加载实测，品牌版 Chrome 157 在本环境拒绝命令行 `--load-extension`，未直接在 Chrome 中加载实测。
7. **`getState()` 的短暂兜底**：在 content 首次发布前（极短窗口）或 content 被禁用时会返回 `available:false` 的兜底对象；需要区分“尚未就绪”与“可用”时检查 `available`。
8. `chrome.storage.session` 只在本次浏览器会话/扩展生命周期内有效，不是持久化配置；无状态时 `GET_STATUS.status` 为 `null`。
