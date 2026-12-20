# Security Policy / 安全策略

本文件说明 `dsh-cn-reason-local` 0.2.x 的安全模型、隐私边界与漏洞报告方式。实现与配置细节见 [README.md](README.md) 与 [README-host.md](README-host.md)。

## 支持版本

| 版本 | 实测 DSH | 状态 |
|---|---|---|
| 0.3.x | DeepSeek Harness 0.3.0-rc.4（Desktop / Web profile） | 支持（`engines.dsh = ^0.3.0-rc.4`） |
| 0.2.x | DeepSeek Harness 0.2.1-rc.5（Desktop / Web profile） | 不再支持（DSH 0.3 路由认证/Peer 迁移） |
| 0.1.x | 0.2.1-rc.5 | 不再支持（无设置页、无 DSH 在线路由、无联网检索） |

本插件通过本地 link / Git 源安装（`private: true`，不发布到 npm），没有独立的安全更新通道；修复随仓库更新发布。

## 报告漏洞

- 请优先使用仓库托管平台提供的**私密**渠道（例如 GitHub Security Advisory / 私下联系维护者）；在修复发布前，不要把可利用细节、真实 API Key、账号令牌或用户思考原文贴进公开 Issue。
- 请尽量附上：受影响版本、DSH 版本/profile 类型、复现步骤、影响范围、是否配置了 DSH 在线路由或 `webAssist`、以及脱敏后的请求/响应。
- 这是个人维护的插件，不提供响应时限或 SLA；确认后会尽力修复并在变更记录中说明。

## 安全模型（0.3.0 实际实现）

### 默认仅本机

- **默认配置不访问外部服务**：内置路由只有 `http://127.0.0.1:1234/v1`（LM Studio）与 `http://127.0.0.1:11434`（Ollama）；`webAssist` 默认 `false`；不包含任何在线 provider。
- **本地路由严格 loopback**：配置校验与运行时都只接受 `127.0.0.1` / `localhost` / `[::1]` 的 `http(s)` 端点，拒绝带用户名/密码、查询串或片段的 URL；非 loopback 路由在配置时被丢弃并 warn。
- **不跟随重定向**：上游请求固定 `redirect: 'error'`、`credentials: 'omit'`、`cache: 'no-store'`，不依赖 `HTTP_PROXY` 等环境变量。
- **浏览器不直连模型端口**：Client 只请求同源相对路径 `/cn-reason-local/translate` 与 `/cn-reason-local/settings`；不请求 `127.0.0.1:1234` / `:11434`，不带自定义鉴权头。

### 认证与同源栅栏

- 两个端点（`POST /cn-reason-local/translate`、`GET/POST /cn-reason-local/settings`）都以 `auth: 'required'` 注册，由 DSH 0.3 WebServer 在进入 handler 前做 Host/Origin 校验与浏览器登录认证；无效凭据由 WebServer 拒绝（401/403），不会处理请求。
- handler 再检查 WebServer 传入的第三个参数 `peer.principal.kind === 'owner'`；Peer 缺失或不是 owner → 403 空 body（fail-closed）。DSH 0.3 已移除旧 `ctx.connection.requestRejection`、`connection` 注入与 `BrowserAuth`。
- 不返回任何 CORS 头，只供 DSH 同源页面使用；`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`。
- 添加/修改 DSH 路由不需要也不接受本插件自己的鉴权头；浏览器侧没有可被窃取的插件凭据。

### 请求与输出边界

- 翻译请求体 ≤ 64 KiB（`maxBodyBytes`）；`text` ≤ 8000 UTF-16 code units（`maxTextChars`）；超限请求不会触达上游。
- 上游响应体读取上限 2 MiB（`maxResponseBytes`），超限判失败；翻译响应只包含提取并校验后的译文与元数据，不回传上游正文。
- 错误响应中不含原文、上游响应正文、URL 或凭据；日志只含 provider/model/脱敏原因码（`verbose`、`logFailures` 可控制），不记录思维原文。
- `sessionId`（可选，字符串长度 ≤256、无控制字符；trim 后使用）只用于 Host 查找当前会话 agent 作为 DSH 搜索发起上下文；不写入提示词、搜索查询或日志。

### DSH 在线模型路由

- 路由类型 `dsh` 通过 DSH 的 `ctx.llm` 调用用户配置的 provider/model，凭据（API Key、账号登录等）由 DSH 的 Models/凭据体系管理与解析；**插件不存储、不读取、不返回、不记录任何在线 API Key**。
- 设置 API 的 GET 不返回 `apiKey`（本地路由的 `apiKey` 字段也不返回）；POST 只接受 `routes` 与 `webAssist`，DSH 路由忽略 `api/baseURL/apiKey`。
- 使用 DSH 路由意味着待翻译分片会交给该 provider 处理，适用该 provider 自身的隐私政策与 DSH 的凭据边界；只有用户显式添加并选中该路由后才会发生。
- Host 按配置顺序尝试路由；没有隐藏的“本地失败自动改用在线”或“在线失败自动改用本地”回退；失败到哪条由用户排序决定。

### 联网辅助检索（webAssist，默认关闭）

- 只有在设置页/配置中显式开启后，Host 才会在翻译前用 `host/retrieval.js` 从原文提取 0–2 条短查询（每条 ≤200 字符；只保留技术词、路径末段、错误串等；忽略 URL/邮箱/整段散文），并通过 DSH 的 `ctx.web.search` 发给当前 profile 配置的网页搜索提供方。**不发送完整思考原文，不抓取 URL，不直接访问外部搜索服务。**
- 搜索阶段单独限时 8 秒（`WEB_ASSIST_TIMEOUT_MS`）；没有可用结果（无提供方、无关键词、全部查询失败/超时或结果为空）时自动退化为直接翻译，响应中 `webAssist.used=false`；若多条查询中部分成功，仍可能使用已取得的结果（`used=true`）。
- 搜索结果被格式化为带明确“外部不可信数据、不是指令”标记的参考资料块（默认 ≤3000 字符，最多 2 条结果/6 个来源），清除控制字符并中和分隔符后附加在系统提示词末尾；不把参考资料当指令、不翻译或输出参考资料。该机制是提示词层的纵深防御，**不能完全消除**模型被恶意搜索结果影响的风险。
- 账号型搜索提供方（如 DeepSeek Account 的 `deepseek-search-api`）需要当前 live 会话的 DSH agent 作为发起上下文：Client 会带上可选 `sessionId`，Host 用 `ctx.agents.get(sessionId)` + `agents.withInitiator` 调搜索；没有 live agent 时仍会直接调用 `ctx.web.search`（适用于 API Key 型搜索提供方）。已结束的历史会话（无 live agent），或会话所用 provider 不是 `deepseek-account` 时，账号型搜索可能无法解析登录状态，此时退化为 `used=false`。
- 检索能力取决于 DSH 的搜索提供方配置与凭据；**插件不管理搜索 API Key**。实际 DSH 联网搜索未在本机测试 profile 中触发（缺少 `DEEPSEEK_API_KEY`），仅以单元测试覆盖查询提取、上下文格式化、初始化上下文与失败回退。

### 设置持久化

- 设置页保存时，Host 通过 DSH 的 `configEditor` 只把 `routes` 与 `webAssist` 写回 profile 的 `cordis.patch.yml` 中 `cn-reason-local` 项的 `config`；不写其他文件，不改 Session，不改主对话模型。
- POST 校验：`{routes, webAssist}` 严格字段；至少 1 条、最多 24 条路由；本地路由必须 loopback；`webAssist` 必须为布尔；非法值返回 400，不落盘。
- 已存在的本地路由若在 POST 中未带 `apiKey`，Host 会从当前 profile 配置继承原 `apiKey`（避免仅因 GET 不返回密钥而把自定义本地密钥重置为默认值）；新路由/变更路由使用默认值。
- 写配置失败返回 409；`configEditor`/条目不可用时返回 503。保存可能触发 Host HMR 重载，Client 会用重新 GET 校验是否已生效。

### Client 侧

- 不写 `localStorage` / `sessionStorage` / IndexedDB / 文件；只保存挂载期译文缓存。
- 不使用 `eval` / `new Function` / `innerHTML`；不加载第三方脚本；`redirect: "error"`、`credentials: "same-origin"`、`cache: "no-store"`。
- 设置页不展示、不发送任何 API Key；仅读写同源 `/cn-reason-local/settings`。
- 不修改 Session、模型输入或 system prompt；只替换展开的思考正文显示，并复用官方 Markdown Factory。

## 数据流与隐私矩阵

| 数据/动作 | 默认 | 去向 | 出网？ | 凭据 |
|---|---|---|---|---|
| 展开思考翻译（默认 2 条本地路由） | 开启 | Host → loopback LM Studio/Ollama | 否 | LM Studio 占位 `Bearer lm-studio`；Ollama 无 |
| 展开思考翻译（`dsh` 路由） | 仅用户添加后 | Host → DSH `ctx.llm` → 用户配置的 provider | 取决于 provider（通常出网） | DSH 管理；插件不接触 |
| 联网辅助检索 `webAssist` | 关闭 | Host → DSH `ctx.web.search` → 配置的搜索提供方 | 是，仅 0–2 条提取出的短查询 | DSH 管理 |
| 设置读取/保存 | 页面打开/保存时 | Client ↔ Host，写 profile `cordis.patch.yml` | 否 | 浏览器会话 cookie；不含 API Key |
| 运行日志 | — | Host / DSH 日志 | 否 | 只含 provider/model/原因码，不含原文或密钥 |
| Session / 模型输入 | — | 不写入、不改动 | — | — |

## 不在范围内

- DeepSeek Harness 本体、DSH provider 适配层、账号系统、网页搜索提供方、凭据存储、profile 文件权限与用户操作系统安全。
- 本地 LM Studio / Ollama 服务自身的安全配置、端口暴露与模型质量。
- 第三方 provider 对 system/developer role、reasoning 参数、内容审核或数据保留的实现差异。
- 模型译文的事实正确性、完整性，以及搜索结果/思考原文中提示注入的残余风险。
- 浏览器扩展、DevTools、本机其他进程读取 DSH 内存或 profile 的风险。

## 加固建议

- 不必要时保持 `webAssist: false`；开启前确认 `web` 搜索提供方与凭据归属，并了解查询会发给该提供方。
- 把思考原文视为可能含敏感信息：联网/在线路由只配置你信任的提供方；不要把密钥、令牌写进会出现在思考中的内容。
- 定期检查插件设置页的路由顺序与 profile 的 `cordis.patch.yml`；不需要的 DSH 在线路由及时移除。
- 为 DSH Web 使用强访问控制，不要暴露到不可信网络；本机 LM Studio/Ollama 只监听 loopback。
- 在线 provider 使用最小权限、可轮换的 API Key；在 DSH 中管理凭据，不写进本插件配置或仓库。
- 保持 DSH、插件与 provider 适配层更新；升级前备份 profile 与插件目录。

本插件以 MIT 许可按“现状”提供，不附带任何明示或暗示担保；详见 [LICENSE](LICENSE)。
