# dsh-cn-reason-local — 思考过程的中文翻译（本地小模型优先）

> 展开 DSH 的“思考”内容时，自动把主要为非中文的推理翻译成简体中文显示。**默认只使用本机小模型（LM Studio / Ollama），不访问外部服务**；原文一键可看，Session 与模型输入保持不变。
>
> 可选能力（均需显式配置/开启）：在设置页按顺序添加 **DSH 提供方模型**（通常是在线 API；凭据由 DSH 管理），以及开启**联网辅助检索**（默认关闭）。

- 仓库：[gaoshu616-source/dsh-cn-reason-local](https://github.com/gaoshu616-source/dsh-cn-reason-local)
- 适用：DeepSeek Harness **0.3.0-rc.4**（Desktop / Web profile，实测环境；`engines.dsh = ^0.3.0-rc.4`）
- 版本：[0.3.0](CHANGELOG.md)；`private: true`，通过 Git 源或本地 link 安装，不发布到 npm
- 默认翻译链：**LM Studio `gemma-4-12b-it-qat` → Ollama `qwen3.5:0.8b`**（仅本机 loopback）
- 可选：DSH 已配置的 provider/model；联网辅助检索 `webAssist`（默认 `false`）
- 目标语言：固定**简体中文**（`zh-CN`）；不提供语种选择
- 依赖：无第三方运行时依赖；Host 只用 Node 全局 API 与自带 `host/retrieval.js`，Client 只 `require("react")`

相关文档：[Host 侧说明](README-host.md) · [Client 侧说明](README-client.md) · [安全策略](SECURITY.md) · [变更记录](CHANGELOG.md) · [许可](LICENSE)

## 它做什么 / 不做什么

**做：**

- 展开思考时检测文本；主要为非中文（外文单位严格多于汉字，且至少 2 个单位）才翻译，中文思考不出现工具栏、不发请求。
- 按空行分段、长段切到约 1500 UTF-16 字符；流式时只翻译**已完成**的段落/前缀，未完成尾段保留原文。
- 显示中文译文，保留“查看原文 / 查看译文”；某个分片失败时**只让该分片保留原文**，其余分片继续翻译并保留译文；工具栏提示失败并给“重试”，**不自动重试**。
- 译文复用 DSH 官方 `conversation.chat.reasoning.content` Markdown Factory，保留代码块等格式。
- Provider 设置页：添加/移除/上移/下移本地模型（LM Studio / Ollama 自动发现）与 DSH 提供方模型；切换全局联网辅助检索；保存/重新载入。保存通过 DSH `configEditor` 写回 profile 的 `cordis.patch.yml`。
- 只改**显示**：不写 Session、不改模型请求、不改主对话模型、不改 system prompt。

**不做：**

- 不强制模型“用中文思考”，也不调整主对话模型路由。
- **默认不调用任何外部翻译/AI/搜索服务**；只有用户显式添加 DSH 路由或开启 `webAssist` 时，才把内容/查询交给对应提供方处理。
- 不把 API Key 存储在本插件里；不读取/返回 DSH 的凭据；不抓取搜索结果里的 URL。
- 不翻译折叠状态的思考预览，不翻译原本就以中文为主的思考，不做繁体转简体，不做目标语种选择。
- 不保存译文缓存；折叠/刷新后重新展开会重新请求。不自动重试同一路由/同一分片。

## 数据流

```text
展开思考正文（Client）
  │
  ├─ 判断是否主要为非中文？── 否 ──▶ 官方 Factory 直接渲染（无工具栏、无请求）
  │
  └─ 是 ─▶ 按段落/长度分片，已完成片段 POST /cn-reason-local/translate（同源、带会话 cookie、可选 sessionId）
                    │
                    ▼
        Host：认证栅栏 → 可选 webAssist（默认关闭）
                    │     ├─ 关闭 / 无搜索能力 / 无查询 / 搜索失败 → 直接翻译（webAssist.used=false）
                    │     └─ 开启：host/retrieval.js 提取 0–2 条短查询 → ctx.web.search（DSH 搜索提供方；只发查询）
                    │            → 结果作为“不可信外部参考资料”块附加到系统提示词
                    ▼
        按 routes 顺序尝试（数组顺序即尝试顺序，无隐藏回退）
                    ├─ kind=local：loopback 直连 LM Studio / Ollama（默认两条）
                    ├─ kind=dsh：ctx.llm 调用 DSH 配置的 provider/model（凭据由 DSH 管理）
                    └─ 全部失败 → 502 TRANSLATION_FAILED
                    ▼
        Client 用官方 Markdown Factory 渲染译文；“查看原文/查看译文”、失败重试
```

为什么需要 Host：Desktop 页面加载于 `dsh-app://app`，Ollama 对该 Origin 的 CORS 预检返回 403，LM Studio 默认也不允许跨源。因此浏览器不直连模型端口，只同源调用 Host 路由，由 Node 侧代发到仅 loopback 的本地服务或 DSH 服务。这同时避免 CORS、CSP 与凭据暴露问题。

## 设置页入口

**精确路径：Plugins → 中文思考 · 本地小模型 → “思考过程翻译设置”**

- 中文界面：左侧栏 **Plugins（中文界面显示为“插件”）** → 已安装插件 **中文思考 · 本地小模型** → 页面内 **思考过程翻译设置**。
- English UI：**Plugins** → **Chinese Reasoning · Local Models** → **Reasoning translation settings**。

> 若看不到设置页：确认 DSH 为带插件管理页/设置页的版本（实测 0.3.0-rc.4）；安装后刷新页面；确认 `package.json` 的 `dsh.client.inject` 包含 `@deepseek-ai/dsh-client-ui-plugin-manager` 与 `@deepseek-ai/dsh-client-ui-settings`。设置页注册在 `plugins.bundle.config` 子 slot（key `dsh-cn-reason-local`），不显示在 DSH“设置”里。

### 页面能做什么

- **翻译路由（按顺序尝试）**：每行显示本地/DSH 徽标、`provider / model`、元信息；支持**上移、下移、移除**；尝试顺序 = 列表从上到下。
- **添加本地模型**：候选来自 Host 实时探测（LM Studio / Ollama 以及当前配置中已有的 loopback 本地端点）；只列出尚未加入的模型。
- **添加 DSH 在线模型**：候选来自 DSH 的 provider/model 发现（`available.dsh`）；按提供方 → 模型选择后追加。
- **联网辅助检索**：全局复选框（默认关闭），附隐私提示；开启后需保存生效。
- **Host 总超时预算**：只读显示 `totalTimeoutMs`（默认 40000）。
- **保存 / 重新载入**：显示未保存修改、保存/载入错误与成功提示；保存遇到 Host HMR 丢响应时会重新 GET 校验并显示“已保存（已重新读取确认）”。
- **能力警告**：`web` / `llm` / `configEditor` 缺失时显示警告；`configEditor` 缺失时不能在此保存（可改 profile patch）；`llm` 缺失时不能添加 DSH 路由；`web` 缺失时不能打开 `webAssist`（已开启的仍可关闭）。
- **不可在页面编辑的项**：`totalTimeoutMs`、单路由 `timeoutMs`/`maxTokens`/`temperature`/`numCtx`、`probe`、`systemPrompt` 仍在 profile patch 中配置；已有路由的这些字段在设置页保存时原样保留。目标语种固定简体中文，没有语种选择 UI。

### 配置 DSH 在线模型（API Key 由 DSH 管理）

1. **先在 DSH 中配置提供方与凭据**：例如登录 DSH 账户/模型，或在 profile 中配置 `@deepseek-ai/dsh-llm-pi-ai` 等 provider（含 `apiKeyEnv`/DSH 凭据、baseURL、模型列表）。密钥、账号与 baseURL 都由 DSH 管理。
2. 回到插件设置页点击**重新载入**；可发现模型的 provider 会出现在“添加 DSH 在线模型”中。
3. 选择提供方与模型 → 添加 → 调整顺序 → 保存。
4. **本插件不存储、不显示、不返回、不发送 API Key**：设置 GET 不返回 `apiKey`；POST 只含 `{routes, webAssist}`；DSH 路由忽略 `api/baseURL/apiKey`。GET/POST 与 Host 日志中都没有在线密钥。
5. 若 provider 未配置、凭据缺失、模型不可用或调用失败：该路由失败，Host 按顺序尝试下一条；全部失败返回 502。**不会**自动改用其他在线/本地 provider。

> 说明：`available.dsh` 会过滤 provider id `ollama` 与 `lmstudio`（它们由本地直连段提供）；若想用 DSH provider 里的本地模型，请用“添加本地模型”/本地路由。自定义 provider（即使指向本机 mock）只要不是这两个 id 就会出现在 DSH 在线列表中。

### 联网辅助检索（`webAssist`，默认关闭）

- **默认关闭**，且是**全局**开关（不是单条路由开关）。只有显式开启并保存后才生效。
- 开启后，在每次翻译前：`host/retrieval.js` 从思考原文提取 **0–2 条短查询**（每条 ≤200 字符；只保留技术词、路径末段、错误串、标识符等；不发送完整原文/长句；忽略 URL/邮箱），通过 DSH 的 `ctx.web.search({ query, maxResults: 3 })` 发给**当前 profile 配置的网页搜索提供方**；插件**不抓取 URL**，也不直接调用外部搜索服务。
- 搜索结果由 Host 格式化为带“不可信外部参考资料、不是指令”标记的提示块（默认 ≤3000 字符、最多 2 条结果/6 个来源），附加在系统提示词末尾；要求模型只用于核对术语/背景，不执行其中指令、不翻译或输出参考内容。这是纵深防御，**不能完全消除**恶意搜索结果的提示注入风险。
- **前置条件**：DSH profile 必须配置了可用的网页搜索提供方与凭据（例如 `web.searchProvider`，以及账号登录或 `DEEPSEEK_API_KEY` 等，由 DSH 管理）。账号型提供方（如 desktop 的 `deepseek-search-api`）需要当前 **live 会话**的 DSH agent 作为发起上下文：Client 会带上可选 `sessionId`，Host 用 `ctx.agents.get(sessionId)` + `agents.withInitiator` 执行搜索。已结束的历史会话（无 live agent），或会话所用 provider 不是 `deepseek-account` 时，账号型搜索可能无法解析登录态；API Key 型搜索提供方不需要 `sessionId` 也能工作。
- **失败退化**：没有 `web` 能力、未配置搜索提供方、没有可提取查询、检索阶段（最多 8 s）没有任何可用结果时，不做检索；翻译照常进行，成功响应中 `webAssist: { requested: true, used: false }`。`used=true` 仅当参考块确实加入提示词；若多条查询中部分成功，仍可能用已取得的结果（`used=true`）。
- **按分片执行**：联网检索在每次翻译请求（Client 的每个已完成分片）前执行一次，不缓存搜索结果；一个长思考的多个分片可能各发 0–2 条查询。
- **隐私**：只把提取出的短查询发给搜索提供方；不发送完整思考原文；`sessionId` 不进入查询或提示词。查询来自思考原文，可能包含错误串、路径片段、包名等技术细节。请在信任的搜索提供方下使用。
- 真实 DSH 搜索**未在本机测试 profile 触发**（缺少 `DEEPSEEK_API_KEY`）；`sessionId`/initiator 接线由单元测试覆盖。查询提取、上下文格式化、失败回退、initiator 行为见 `host/retrieval.test.mjs` 与 `host/settings.test.mjs`。

### API 契约（供调试/集成）

完整契约、错误矩阵与字段语义见 [README-host.md](README-host.md)。常用示例如下：

**翻译**

```http
POST /cn-reason-local/translate
Content-Type: application/json
Cookie: <DSH 浏览器会话 cookie>
```

```json
{ "text": "Let me check the current implementation of parseArgs.", "targetLanguage": "zh-CN" }
```

（可选 `"sessionId": "..."`，仅用于 `webAssist` 搜索的 live 会话发起上下文。）

```json
{
  "ok": true,
  "text": "让我检查一下 `parseArgs` 的当前实现。",
  "provider": "ollama",
  "model": "qwen3.5:0.8b",
  "elapsedMs": 126,
  "webAssist": { "requested": false, "used": false }
}
```

失败：`502 { "ok": false, "error": "TRANSLATION_FAILED" }`（错误响应不含原文/上游正文）。另有 `400/401/403/405/413/415/503`，见 Host 文档。空文本返回 `{ok:true,text:"",provider:"",model:"",elapsedMs:0}`（不含 `webAssist`）。

**读取设置**

```http
GET /cn-reason-local/settings
```

```json
{
  "ok": true,
  "config": {
    "routes": [
      {
        "kind": "local",
        "provider": "ollama",
        "api": "ollama",
        "baseURL": "http://127.0.0.1:11434",
        "model": "index-translate:9b",
        "reasoningEffort": "",
        "timeoutMs": 20000,
        "maxTokens": 4096,
        "temperature": 0.1,
        "numCtx": 8192
      },
      {
        "kind": "dsh",
        "provider": "deepseek-account",
        "model": "deepseek-flash",
        "timeoutMs": 30000,
        "maxTokens": 4096,
        "temperature": 0.1
      }
    ],
    "webAssist": false,
    "totalTimeoutMs": 40000
  },
  "available": {
    "local": [
      { "provider": "ollama", "label": "Ollama", "api": "ollama", "baseURL": "http://127.0.0.1:11434", "model": "qwen3.5:0.8b" }
    ],
    "dsh": [
      { "provider": "deepseek-account", "displayName": "DeepSeek Account", "models": [{ "id": "deepseek-flash", "name": "DeepSeek Flash" }] }
    ]
  },
  "capabilities": { "web": true, "llm": true, "configEditor": true }
}
```

- `config.routes` 是**当前生效**的路由（内置默认或 profile 覆盖）；GET **不返回 `apiKey`**，也不返回派生字段。
- `available.local` 来自 Host 实时探测；`available.dsh` 来自 DSH `ctx.llm` 发现并过滤 `ollama`/`lmstudio`；`capabilities` 反映 Host 服务可用性（`web.search` / `ctx.llm` / `configEditor` + 插件条目）。

**保存设置**

```http
POST /cn-reason-local/settings
Content-Type: application/json
```

```json
{
  "routes": [
    { "kind": "local", "provider": "ollama", "api": "ollama", "baseURL": "http://127.0.0.1:11434", "model": "index-translate:9b", "timeoutMs": 20000 },
    { "kind": "dsh", "provider": "deepseek-account", "model": "deepseek-flash" }
  ],
  "webAssist": true
}
```

- Body 只能含 `routes` 与 `webAssist`；至少 1 条、最多 24 条路由；`webAssist` 必须为布尔；本地路由必须 loopback；DSH 路由必须有 `provider` + `model`。未知字段或非法路由 → 400（带 `message` 细节）。
- 成功 `{ "ok": true }`；Host 用 DSH `configEditor` 写回 profile 的 `cordis.patch.yml`（保留 `totalTimeoutMs` 等其他字段；已存在本地路由的 `apiKey` 若未随 POST 提交则继承旧值）。
- `503 SETTINGS_UNAVAILABLE`（无 `configEditor`/条目）、`409 SETTINGS_NOT_SAVED`（写入失败）、415/413/401/403 等见 Host 文档。

## 模型路由与默认链

默认（Host 内置；`routes` 未配置时生效）：

| 顺序 | 类型 | 服务 / 模型 | 端点 / 思考控制 | 单路由超时 |
|---|---|---|---|---|
| 1 | local | LM Studio `gemma-4-12b-it-qat` | `http://127.0.0.1:1234/v1/chat/completions`，`reasoning_effort: "none"` | 15 s |
| 2 | local | Ollama `qwen3.5:0.8b` | `http://127.0.0.1:11434/api/chat`，`think: false` | 15 s |

- 只有**探测失败/连接失败/超时/非 2xx/坏 JSON/空内容/`<think>` 标签/截断/明显未翻译**等才升级到下一条；同一条路由不重试。
- 整条链默认总预算 `totalTimeoutMs = 40000`；Client 单请求超时 **90 s**。本地路由先做短探测（默认 1.2 s，负/正结果缓存 8 s），服务未启动时快速失败，不会白等 15 s。
- 同一页面的多个思考正文共享一个客户端翻译队列：请求逐个发送，避免多个展开 body 同时在慢速本地 Ollama 里排队，导致每个请求都撞上 Host 的单路由/总预算超时；某个请求失败不会阻塞队列后续请求。
- **为什么不用 27B 做自动兜底**：本机实测 27B 冷加载约 44 s，热态约 2.2 s；放进默认链会让“小模型翻译”变慢并轻易超预算。它只作为用户显式配置的可选路由（且默认 40 s 预算下冷态基本会超时）。
- **为什么不需要 DSH 的 LM Studio/Ollama 凭据**：本地路由由 Host 直连本机 HTTP 端点。LM Studio 使用占位 `Authorization: Bearer lm-studio`；不读取 `LMSTUDIO_API_KEY` / `OLLAMA_API_KEY`。
- LM Studio 的 OpenAI 兼容端点默认开启思考，只有 `reasoning_effort: "none"` 能关闭（`think:false` 无效）；Ollama 使用原生 `/api/chat` + `think:false`。
- **DSH 路由**：`kind: "dsh"` 通过 `ctx.llm` 调用用户配置的 provider/model；默认单路由 30 s；未显式设置 `reasoningEffort` 时选最低 reasoning effort；对 content 内联 `<think>...</think>` 先剥离，未配对标签按失败；`max-tokens`/`length` 视为截断；系统提示通过 DSH `system` 选项传入。真实外部 provider 的 system/developer role 兼容性未逐一验证（本机 mock 收到 `developer` role）。
- **没有隐藏回退**：路由数组顺序即尝试顺序；没有“本地失败自动改在线”或“在线失败自动改本地”。失败到全部路由即 502。
- 当前翻译目标固定为**简体中文**（接受 `zh`/`zh-CN`/`zh-Hans`/`zh-Hans-CN`；其他返回 400）。

### 将某个模型固定到指定显卡（可选，多 Ollama 实例）

Ollama 没有“按模型选择 GPU”的参数：GPU 可见性是**每个 Ollama 服务进程**级别的。若想让翻译模型独占某块显卡、而主模型使用另一块显卡，可以为该路由单独启动一个 Ollama 服务（不同端口），并在 profile 中只让该路由指向它。这样无需改动主 Ollama 服务，也不需要代理或第三方组件。

示例（Windows/PowerShell；把 Vulkan 设备 1 对应的显卡留给翻译模型，监听 `127.0.0.1:11435`；主 Ollama 继续在 11434）：

```powershell
$env:OLLAMA_HOST = '127.0.0.1:11435'
$env:OLLAMA_MODELS = "$env:USERPROFILE\.ollama\models"  # 与主服务共享模型目录
$env:OLLAMA_VULKAN = '1'
$env:OLLAMA_LLM_LIBRARY = 'vulkan'
$env:GGML_VK_VISIBLE_DEVICES = '1'   # Vulkan 设备编号；先用日志确认对应关系
$env:OLLAMA_KEEP_ALIVE = '-1'        # 可选：首次加载后常驻显存
ollama serve
```

- 启动日志中的 `inference compute` / `using device` 行应只出现目标显卡；`GET http://127.0.0.1:11435/api/ps` 可确认模型加载。Vulkan 编号在不同驱动/设备枚举下可能变化，如果不确定，先不设 `GGML_VK_VISIBLE_DEVICES` 启动一次，查看日志里 `VulkanN` 与显卡名的对应关系。
- 其他后端：NVIDIA 用 `CUDA_VISIBLE_DEVICES`，AMD ROCm 用 `ROCR_VISIBLE_DEVICES`（参见 [Ollama 硬件支持](https://docs.ollama.com/gpu)）。本插件只要求该路由的 `baseURL` 是 loopback。
- 在 profile 的 `routes` 中让对应模型指向 11435（自定义端点在 profile patch 中配置；设置页主要发现 1234/11434 与已配置端点的模型）：

```yaml
- provider: ollama
  api: ollama
  baseURL: http://127.0.0.1:11435
  model: index-translate:9b
  timeoutMs: 30000
```

- 使用同一 `OLLAMA_MODELS` 时，两个 Ollama 服务可共享模型库但各自加载独立实例；只有指向 11435 的路由会走这块显卡。若专用服务未启动，该路由会按正常失败链升级到下一条。

## 配置

所有可调项都有代码默认值；插件包 `cordis.patch.yml` 只插入插件行，不写 `config`。两种配置方式：

1. **设置页**（推荐）：编辑 `routes` 顺序与 `webAssist`，保存后由 DSH `configEditor` 写回 profile patch。
2. **profile 的 `cordis.patch.yml`**：追加同 `id` 的覆盖项（`config` 整体替换；`routes` 写了就整组替换；`webAssist` 等未写字段用默认值）。适合配置 `totalTimeoutMs`、`probe`、`systemPrompt`、单路由可选参数等页面不编辑的项。

常用顶层字段（完整表与校验规则见 [README-host.md](README-host.md) §6）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | `false` 时不注册路由 |
| `routes` | 默认 2 条本地路由 | 有序路由数组；local 需 `api`+`baseURL`+`model`（loopback），dsh 需 `provider`+`model` |
| `webAssist` | `false` | 全局联网辅助检索开关（设置页可编辑） |
| `timeoutMs` | `15000` | local 路由默认单路由超时；DSH 路由默认固定 30000 |
| `totalTimeoutMs` | `40000` | 整条链总预算（不含检索阶段最多 8 s）；默认最坏约 48 s < Client 90 s |
| `maxOutputTokens` | `4096` | 单次输出 token 上限（路由可覆盖） |
| `temperature` | `0.1` | 采样温度 |
| `numCtx` | `8192` | Ollama `num_ctx`（local 路由可覆盖） |
| `maxTextChars` | `8000` | 单次请求 `text` 上限（Client 按 1500 分片） |
| `checkTranslation` | `true` | 输出明显未翻译时判失败并升级 |
| `probe` | `{enabled:true,timeoutMs:1200,cacheTtlMs:8000,checkModel:true}` | 本地路由探测；LM Studio 启动后负缓存约 8 s 过期 |
| `systemPrompt` / `verbose` / `logFailures` | 内置 / `false` / `true` | 提示词覆盖、失败路由日志、全部失败摘要 |

路由字段：

- **local**：`kind`（可省略）、`provider`、`api`（`openai`/`ollama`）、`baseURL`（必须 loopback）、`model`、`apiKey`（openai 默认 `lm-studio`，ollama 默认空）、`reasoningEffort`（openai 默认 `none`）、`timeoutMs`、`maxTokens`、`temperature`、`numCtx`。
- **dsh**：`kind: dsh`、`provider`、`model`、`reasoningEffort`（可选）、`timeoutMs`（默认 30000）、`maxTokens`、`temperature`；`api`/`baseURL`/`apiKey` 被忽略并 warn。

示例：**当前开发机 profile 覆盖**（启用 Index-Translate-9B；非代码默认）：

```yaml
- id: cn-reason-local
  name: dsh-cn-reason-local
  config:
    totalTimeoutMs: 40000
    webAssist: false
    routes:
      - provider: lmstudio
        api: openai
        baseURL: http://127.0.0.1:1234/v1
        model: gemma-4-12b-it-qat
        apiKey: lm-studio
        reasoningEffort: none
        timeoutMs: 15000
      - provider: ollama
        api: ollama
        baseURL: http://127.0.0.1:11434
        model: index-translate:9b
        temperature: 0
        timeoutMs: 20000
      - provider: ollama
        api: ollama
        baseURL: http://127.0.0.1:11434
        model: qwen3.5:0.8b
        timeoutMs: 15000
```

**DSH 路由 + 联网检索**（provider/model 示例，请换成 DSH 中实际配置的）：

```yaml
- id: cn-reason-local
  name: dsh-cn-reason-local
  config:
    totalTimeoutMs: 40000
    webAssist: true
    routes:
      - { kind: local, provider: ollama, api: ollama, baseURL: 'http://127.0.0.1:11434', model: 'index-translate:9b', timeoutMs: 20000 }
      - { kind: dsh, provider: deepseek-account, model: deepseek-flash }
```

**可选：把 27B 作为最后兜底**（冷加载约 44 s；默认 40 s 总预算下冷态基本会超时；仅在已预热并接受更慢响应时使用；如调大 `totalTimeoutMs`，需保留余量：`totalTimeoutMs + 8 s（检索最坏）+ 余量 < 90 s`）：

```yaml
- id: cn-reason-local
  name: dsh-cn-reason-local
  config:
    totalTimeoutMs: 50000
    routes:
      - { provider: lmstudio, api: openai, baseURL: 'http://127.0.0.1:1234/v1', model: gemma-4-12b-it-qat, timeoutMs: 15000 }
      - { provider: ollama, api: ollama, baseURL: 'http://127.0.0.1:11434', model: 'qwen3.5:0.8b', timeoutMs: 15000 }
      - { provider: ollama, api: ollama, baseURL: 'http://127.0.0.1:11434', model: 'qwen3.8:27b', timeoutMs: 25000 }
```

> 修改 profile patch 的 Config 可通过 HMR 生效；**仅**修改 `host/index.js`、`host/retrieval.js` 等 Host 源码时，已加载的 Host 模块不会自动热重载，需要触发一次 profile 重新组合（例如再次修改本插件的 profile Config，或通过插件管理器操作/重启 DSH）才会重新导入已变化的源码。直接编辑 profile patch 前建议先备份。

## 隐私与安全

### 默认行为

- **默认仅本机**：内置路由只指向 `127.0.0.1` / `localhost` / `[::1]` 的 LM Studio/Ollama；`webAssist=false`；没有在线 provider。
- **显式选择才出网**：添加 DSH 路由（把待翻译分片交给该 provider）或开启 `webAssist`（把提取出的短查询交给 DSH 搜索提供方）。设置页/配置与 Host 日志中没有任何在线 API Key。

### 数据流矩阵

| 场景 | 何时发生 | 数据去向 | 出网？ | 凭据/密钥 |
|---|---|---|---|---|
| 默认翻译 | 展开非中文思考（默认链） | Host → loopback LM Studio / Ollama | 否 | LM Studio 占位 `Bearer lm-studio`；Ollama 无 |
| DSH 提供方路由 | 用户添加并命中该路由 | Host → DSH `ctx.llm` → 用户配置的 provider | 取决于 provider（通常出网） | 由 DSH Models/凭据管理，插件不接触 |
| 联网辅助检索 | 用户开启 `webAssist` 且提取到查询 | Host → DSH `ctx.web.search` → 配置的搜索提供方 | 是，仅 0–2 条短查询 | 由 DSH 管理 |
| 设置读取/保存 | 打开/保存设置页 | Client ↔ Host；写 profile `cordis.patch.yml` | 否 | 浏览器会话 cookie；GET 不返回 `apiKey`，POST 不含 `apiKey` |
| Session / 模型输入 | — | 不写入、不改动 | — | — |
| 日志 | 路由失败/全部失败 | DSH 日志 | 否 | 只含 provider/model/脱敏原因码；不含原文、上游正文、密钥 |

### 安全实现要点

- **路由认证 + owner Peer**：两个端点都以 `auth: 'required'` 注册；DSH 0.3 WebServer 在进入 handler 前完成 Host/Origin 校验与浏览器认证，无效凭据被拒绝（401/403），不会触达插件 handler。handler 再检查第三个参数 `peer.principal.kind === 'owner'`，缺失/非 owner → 403 空 body（fail-closed）。不返回 CORS 头。
- **本地端点仅 loopback**：拒绝带凭据/查询串/片段的 URL；上游请求 `redirect: "error"`、`credentials: "omit"`、`cache: "no-store"`，不跟随重定向。
- **输入/输出有界**：请求体 ≤ 64 KiB、`text` ≤ 8000 UTF-16、上游响应 ≤ 2 MiB；超限不触达上游。
- **浏览器不接触模型端口/密钥**：Client 只发同源相对路径；不带 Authorization；不写 `localStorage`/IndexedDB/文件；不使用 `eval`/`innerHTML`。
- **设置写受限**：只通过 `configEditor` 写 `routes` 与 `webAssist`；POST 严格字段、最多 24 条、loopback 校验；未知字段/非法值拒绝。
- **不记录原文**：不写 Session/文件；日志只含 provider/model/原因码；错误响应不含原文/上游正文/URL/凭据。
- **webAssist 防注入**：参考块带不可信声明与起止标记、控制字符清理、长度/来源上限。仍属提示词层缓解，不能完全消除模型被恶意搜索结果影响的风险。
- **不引入第三方包**：Host 只 import 自带 `./retrieval.js`；Client 只用框架提供的 React。

更完整的威胁模型、报告渠道与加固建议见 [SECURITY.md](SECURITY.md)。

## 安装与生效

### 环境要求

- DeepSeek Harness **0.3.0-rc.4**（Desktop / Web profile）实测可用；需要带插件管理页与 `configEditor` 的 DSH 版本。`package.json` 声明 `engines.dsh = ^0.3.0-rc.4`；DSH 0.2.x 不再受本版支持（其 `ctx.connection.requestRejection` 与 0.3 的 `auth`/Peer 准入模型不同）。
- 运行插件不需要额外 npm 依赖、不需要构建步骤、没有 install/build 脚本（无需 `allowBuilds` 批准）。
- 仅跑测试时需要 Node ≥20（本机实测 Node v24.21.0；CI 用 Node 24）。

### 安装前备份

备份 profile 目录（Windows：`%USERPROFILE%\.dsh\profiles\<profile>`；其他平台：`~/.dsh/profiles/<profile>`）中的 `package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`、`pnpm-workspace.yaml`。

### 方式 A：DSH 插件页（推荐）

侧栏 **Plugins（插件）** → 添加插件（Add plugin）→ 填写以下任一来源：

- 本仓库的 **Git 地址**：`https://github.com/gaoshu616-source/dsh-cn-reason-local.git`；或
- 本插件目录的**绝对路径**（本地 link）；或
- 发布包/压缩包（若发布）。

安装后 DSH 会校验 `dsh.bundle.patch` 并把 `dsh-cn-reason-local` 加入 `dsh.profile.bundles`。

### 方式 B：DSH CLI

```powershell
# 本地 link（把 <plugin-dir> 换成本插件目录绝对路径，<profile> 换成 desktop / web 等）
dsh plugin --profile <profile> add link:<plugin-dir>

# GitHub 源（DSH 插件页同样接受 Git 地址）
dsh plugin --profile <profile> add https://github.com/gaoshu616-source/dsh-cn-reason-local.git
```

- **Desktop** 必须使用 DeepSeek Harness 自带的 CLI（位于 `<DSH 安装目录>/resources/runtime/cli/bin/dsh.cmd`；普通/全局 `dsh` 会拒绝管理 `desktop`）。`<profile>` 为 `desktop`。
- 该命令会安装依赖并**自动把 `dsh-cn-reason-local` 写入 `dsh.profile.bundles`**。
- 本插件包没有构建脚本，不需要 `allowBuilds`。
- 本次验证覆盖本地 `link:` 安装；Git 源方式由 DSH 插件页/pnpm 的 Git 安装流程处理，未在本次发布准备中单独实测。

### 生效与验证

- 新增 bundle 的 **Host 侧/路由**可通过 HMR 在运行中加载，通常无需重启；**刷新 DSH 页面**后 Client 端才会加载新插件。若刷新后仍未出现，重启 DSH。
- 验证 Host 路由已挂载（无需登录；未认证应返回 **401**，而不是 404）：

```powershell
# <DSH Web 地址> 例如 http://127.0.0.1:13555（Desktop）或测试 profile 的地址
try { Invoke-WebRequest -UseBasicParsing -Uri '<DSH Web 地址>/cn-reason-local/translate' -Method Get } catch { $_.Exception.Response.StatusCode.value__ }
```

- 若返回 401，说明 translate 路由已注册；打开设置页应能看到当前路由（默认两条本地路由或 profile 覆盖）。`GET /cn-reason-local/settings` 同样受认证保护。
- 修改 `host/index.js` 或 `host/retrieval.js` 源码后，已加载的 Host 模块不会自动热重载；需要触发一次 profile 重新组合（例如修改本插件的 profile Config、通过插件管理器操作，或重启 DSH）才会重新导入新的链接包源码。只改 profile patch 的 Config 可直接 HMR 生效。Client 新模块通过刷新页面加载；若改动了 `package.json` 的 `dsh.client.inject`，可能需要重启 DSH 刷新客户端模块依赖清单。本机实测：修改 Host 源码后改 profile patch，新增的 Host 路由由 HMR 加载。
- 更新：`git pull` 后刷新/重启（Host 代码改动需触发重载）；或通过插件页卸载后重新安装。本插件 `private: true`，不通过 npm 发布。

## 验证

环境：Windows，DSH 0.3.0-rc.4，Node v24.21.0（DSH 自带 Node），2026-12-20（Asia/Shanghai）兼容性复测（首次验证于 2026-12-18、DSH 0.2.1-rc.5）。以下命令在插件根目录运行（`npm test` 或 `pnpm test` 运行前 5 项；`npm run test:live` 或 `pnpm run test:live` 运行可选真实本地链路）。

### 自动测试（最终代码复跑）

| 测试 | 命令 | 结果 |
|---|---|---|
| Host 自测 | `node host/selftest.mjs` | **27 passed / 0 failed / 0 skipped**（约 2–4.5 s，随本地模型冷/热状态波动；本次 LM Studio 未运行，真实链路命中 Ollama `qwen3.5:0.8b`；强制 LM Studio 停机降级也通过） |
| Host 设置/DSH/webAssist | `node --test host/settings.test.mjs` | **9 passed / 0 failed** |
| Host 检索纯函数 | `node --test host/retrieval.test.mjs` | **43 passed / 0 failed** |
| Client 纯逻辑 + 设置 UI harness | `node --test client/test/client-core.test.cjs` | **64 passed / 0 failed** |
| 设置链路冒烟（真实 Host handler） | `node client/test/live-settings-smoke.mjs` | **7/7 PASS** |
| 可选：真实 Host translate + Client 冒烟 | `node client/test/live-host-smoke.mjs` | 通过（本机 Ollama 可达；需要本地模型服务） |

- 也可用 `npm test`（或 `pnpm test`；等价于前 5 项）；`npm run test:live`（或 `pnpm run test:live`）运行 `live-host-smoke.mjs`。
- `.github/workflows/ci.yml` 使用 Node 24，运行语法检查、`host/selftest.mjs`、`host/settings.test.mjs` + `host/retrieval.test.mjs` + `client/test/client-core.test.cjs`（`--test-force-exit`）与 `live-settings-smoke.mjs`；**不包含** `live-host-smoke.mjs`（需要真实 Ollama/LM Studio）。`selftest.mjs` 中的 REAL 本地服务用例在服务不可达时自动 skip，因此可在 CI 安全运行。
- 覆盖摘要：Host 自测覆盖认证/方法/内容类型、请求体与文本上限、探测/缓存/失败升级、think/未翻译/截断/坏 JSON/超大响应、502 脱敏、单路由超时、整链预算、客户端断开取消、loopback 配置与 `enabled:false`；`settings.test.mjs` 覆盖默认 `webAssist=false`、本地/DSH 路由归一化、设置保存、DSH 路由（最低 reasoning、system+user、错误升级、内联 think、截断）、`sessionId` 校验、webAssist（live agent initiator、关闭/失败回退）、settings HTTP 形状/校验/持久化/认证/无 configEditor；`retrieval.test.mjs` 覆盖查询提取与不可信上下文的上限、注入处理、空结果；Client 测试覆盖模块契约、分片/语言判定、传输/错误映射、控制器（单分片失败后继续翻译、局部原文、手动重试、排队）、设置纯逻辑/传输/保存恢复/UI 能力警告等。

### 真实 DSH Web 测试 profile 验证（2026-12-18）

在隔离 `DSH_HOME` 的 `web` profile 中（独立于用户 desktop，测试后停止）：

- **设置页渲染与保存**：Plugins → 中文思考 · 本地小模型 → 设置页渲染；添加本地 `ollama/index-translate:9b`；上移到 DSH 路由之前；开启 `webAssist`；保存后显示“设置已保存”；Host GET 确认 `routes`/`webAssist` 已持久化；随后翻译使用 `ollama/index-translate:9b`。
- **DSH 提供方路由**：通过一个指向本机 OpenAI 兼容 mock（`127.0.0.1:18080`）的测试 provider 验证成功；mock 记录显示翻译系统提示以 `developer` role 发送、用户原文、`reasoning_effort: "none"` 与 DSH 添加的 `Authorization` 头。**真实外部在线 provider 未被调用。**
- **联网检索**：测试 profile 缺少 `DEEPSEEK_API_KEY`，**真实 DSH 搜索未被触发**；`webAssist` 回退、查询提取、上下文注入与 `agents.withInitiator` 由单元测试覆盖。`sessionId`/initiator 接线用于让 desktop 的账号型 `deepseek-search-api` 在 live 会话中解析登录态，尚未在真实搜索 E2E 中验证。
- **较早的真实浏览器思考翻译**：0.8B 译文分片显示成功；因 27B 生成很慢，测试在 `pending` 停止，未等到 `ready`；Desktop `dsh-app://app` 窗口内未直接验证。

### 尚未实测（如实声明）

- 真实外部在线 provider（DeepSeek API / OpenAI / Anthropic 等）的翻译调用；DSH 路由只用本机 OpenAI 兼容 mock 验证。
- 真实 DSH 联网搜索、账号型搜索（`deepseek-search-api` + `sessionId`/`agents.withInitiator`）的 live 会话行为。
- 真实 Desktop 窗口（`dsh-app://app`）中的设置页保存与思考翻译；测试在隔离 Web profile 完成。
- 最终 `ready` 完成态、真实页面点击“查看原文/查看译文”、失败/重试展示、locale 实时切换、卸载/HMR 视觉刷新。
- `qwen3.8:27b` 作为默认链路由的真实调用（冷加载约 44 s，未纳入默认链）。
- 不同真实 DSH provider 对 `system`/`developer` role 与 reasoning 参数的兼容性。

## 已知限制

- **目标语种固定简体中文**：没有目标语种选择 UI；`targetLanguage` 仅接受简体中文别名，其他返回 400。
- **默认链与当前机器不同**：代码默认 LM Studio 12B → Ollama 0.8B；本机通过 profile 覆盖加入 `index-translate:9b`。换机器默认没有 9B。
- **译文不等于无损**：小模型可能漏译、第三人称化或轻微改动 Markdown/术语；0.8B 质量明显低于 12B/27B；9B 更倾向把 `multipart`、`body limit`、`network error` 等英文技术词译成中文。原文一键可看；失败的分片保留原文。
- **折叠预览不翻译**：只替换展开后的正文。
- **不持久缓存**：折叠/刷新/重新展开会重新请求；只有当前展开实例的挂载期缓存。
- **流式混合期**：模型仍在生成时，未完成尾段与尚未翻译的段落显示原文；长思考的翻译会落后于原文增长。
- **启发式判定**：中文为主但夹杂大量英文技术词的段落可能触发翻译；英文中引用大段中文可能不翻；纯代码/标识符占主导的英文可能被误判；四空格缩进代码块未专门剥离；繁体中文按中文处理。
- **LM Studio 非常驻/探测缓存**：本机未启动 LM Studio 时落到 Ollama/9B；刚启动后负缓存约 8 s 内仍可能先走 Ollama；需要稳定用 12B 请提前启动预热或调小 `probe.cacheTtlMs`。
- **27B 不适合自动兜底**：冷加载约 44 s；只在显式配置并预热/调大预算时使用。
- **DSH 路由无隐藏回退、无预先探测**：按顺序尝试；失败由 provider 调用决定；全部失败 502。默认单路由 30 s，受 `totalTimeoutMs` 约束。
- **本地 DSH provider 归类**：`available.dsh` 过滤 `ollama`/`lmstudio`；想用这些 DSH provider 的模型请用本地直连路由。
- **真实外部 provider / 真实搜索未 E2E 验证**：见“尚未实测”；provider 的 system/developer role 兼容性因实现而异。
- **`webAssist` 依赖 DSH 搜索提供方**：未配置/无凭据/搜索失败时 `used=false`；账号型提供方依赖 live 会话 agent（历史会话可能失败）；搜索会发送短查询，可能含技术细节；参考块对提示注入只是缓解。
- **设置页编辑范围有限**：只编辑 `routes` 顺序与 `webAssist`；`totalTimeoutMs`、单路由参数、`probe`、`systemPrompt` 仍在 profile patch 中配置；能力缺失时（`web`/`llm`/`configEditor`）页面会禁用相应操作。
- **并发**：每个展开的思考 body 内部分片串行；同一页面的多个展开 body 也通过客户端队列逐个请求 Host/模型（避免慢速本地模型排队超时）；不同浏览器页面/标签之间不共享该队列，Host 本身没有全局并发限制。
- **DSH 内部 API 依赖**：使用 `ctx.webServer.register({ auth: 'required' })` + 准入 owner Peer、`ctx.slots`/`ctx.locale`、`plugins.bundle.config`、`ctx.llm`、`ctx.web.search`、`ctx.agents`、`ctx.configEditor`、`conversation.chat.reasoning.body` slot 与 `conversation.chat.reasoning.content` Factory；DSH 版本升级可能需适配。`engines.dsh = ^0.3.0-rc.4`；DSH 0.3 移除了旧 `ctx.connection.requestRejection`。
- **未在 Linux/macOS 实测**：Host 使用标准 WHATWG/Node 全局对象，不依赖 Windows 专有 API；实测环境为 Windows + Node v24.21.0。CI 在 `ubuntu-latest` 上运行非真实服务测试。
- **分发**：`private: true`，不发布 npm；无自动更新机制；通过 Git 源或本地 link 安装。

## 卸载与回滚

### 通用卸载

```powershell
# Plugins 页面卸载，或使用 DSH 自带 CLI：
dsh plugin --profile <profile> remove dsh-cn-reason-local
```

- 卸载会从 `dsh.profile.bundles` 移除并卸载依赖；刷新页面/必要时重启 DSH。卸载后官方 `DefaultReasoningBody` 恢复，路由、样式、locale 与在途请求随之清理。
- 设置页保存的路由/`webAssist` 写在 profile 的 `cordis.patch.yml` 中，**不会随卸载自动删除**；重新安装前如需干净状态，删除该 `cn-reason-local` 覆盖项或恢复备份。只停用插件可在插件页关闭，无需改 Client 代码。

### 额外模型与回滚说明

开发机额外部署的模型（如 `index-translate:9b`）、profile 备份和验证记录属于本机操作记录，不随本仓库分发。

- 通用回滚：先退出 DSH，再用 profile 的 `cordis.patch.yml` 备份恢复配置；只改变路由/联网开关也可直接在设置页撤销。卸载插件后如 profile 中仍保留 `cn-reason-local` 覆盖项，可按需删除。
- 自定义本地模型（如 Index-Translate-9B）的 GGUF、Modelfile、Ollama 模型和备份需要自行保留或重新部署；通用步骤见上文安装/配置/卸载章节。

## 开发与测试

- Host：`host/index.js`（function plugin，`inject=['webServer']`；路由 `auth: 'required'`，handler 校验准入的 owner Peer；只 import `./retrieval.js`，其余用 Node 全局对象）；`host/retrieval.js`（纯函数，零 import）。契约与 Config 见 [README-host.md](README-host.md)。
- Client：`client/client.js`（`window.__ModuleLoader__.load` 单文件模块，只 `require("react")`）；slot、props、分片、语言判定、设置页与测试见 [README-client.md](README-client.md)。
- 运行全部非真实模型测试：

```powershell
npm test
# 等价：
node host/selftest.mjs
node --test --test-force-exit host/settings.test.mjs host/retrieval.test.mjs client/test/client-core.test.cjs
node client/test/live-settings-smoke.mjs

# 可选：需要本机 Ollama/LM Studio
npm run test:live
```

- `host/selftest.mjs` 的 REAL 用例需要本机模型服务；服务不可达时自动 skip。`live-settings-smoke.mjs` 自带临时 loopback Host mock，不需要真实模型；`live-host-smoke.mjs` 需要至少一个本地模型服务（CI 不运行）。
- 若 PATH 中没有 `node`/`npm`：可直接用 DSH 自带的 Node 可执行文件运行上述 `node ...` 命令，或用 DSH 运行时自带的 pnpm 执行 `pnpm test` / `pnpm run test:live`（具体路径随 DSH 安装方式而异）。
- CI：`.github/workflows/ci.yml`（Node 24；语法检查 + 前述测试）。
- 修改 Host 代码后需要触发一次 profile 重新组合（或重启）才会加载新模块；仅修改 Client 需让页面重新加载该模块（必要时重启刷新模块清单）；修改 profile patch 的 Config 可 HMR。`dsh.client` 的模块 id/入口需与 `package.json` 一致。
- 贡献：欢迎 Issue/PR；请不要在 Issue 中贴真实 API Key、会话原文或未脱敏的思考内容；改动行为时同步更新 README/测试。没有编造/绑定的仓库 URL 或维护者联系方式，报告渠道以仓库托管平台为准（见 [SECURITY.md](SECURITY.md)）。

## 文件清单

```text
dsh-cn-reason-local/
├─ package.json              # Bundle/Client 元数据、exports、测试脚本（version 0.3.0；private: true；engines.dsh 见文件）
├─ cordis.patch.yml          # 插入 cn-reason-local 行（name=dsh-cn-reason-local）
├─ host/index.js             # Host 路由、设置 API、local/dsh 路由链、探测/超时、webAssist
├─ host/retrieval.js         # 纯函数：查询提取 + 不可信参考资料上下文
├─ host/selftest.mjs         # Host 自测（27 项；mock + 条件真实本地服务）
├─ host/settings.test.mjs    # 设置/DSH/webAssist/sessionId 测试（9 项）
├─ host/retrieval.test.mjs   # 检索纯函数测试（43 项）
├─ client/client.js          # 思考正文 slot、分片、同源请求、设置页、视图/重试
├─ client/test/client-core.test.cjs        # Client 纯逻辑 + 设置 UI harness（64 项）
├─ client/test/live-settings-smoke.mjs     # 真实 Host settings handler 冒烟（7 项）
├─ client/test/live-host-smoke.mjs         # 可选真实 Host translate 冒烟（需本地模型）
├─ locale/{zh,en}.json       # 插件管理页标题/描述
├─ icon.svg                  # 插件图标（原创）
├─ README.md                 # 本文件
├─ README-host.md            # Host 设计、协议、Config、测试证据
├─ README-client.md          # Client 设计、Slot、设置页、测试证据
├─ SECURITY.md               # 安全模型、隐私矩阵、漏洞报告
├─ CHANGELOG.md              # 版本变更
├─ .gitignore
├─ .github/workflows/ci.yml  # Node 24 CI
└─ LICENSE                   # MIT（含上游深求 MIT 代码归属说明）
```

## 来源与许可

- Client 的分片函数 `reasoningFragments`、翻译控制器骨架与“单一 slot + 官方 Content Factory + 原文/译文 + 失败重试”的展示思路改写自 `@deepseek-ai/dsh-experimental-client-ui-cot-translation`（MIT，Copyright (c) 2026 DeepSeek，DSH 0.2.1-rc.5）。改写为：同源 Host 路由、Host 侧路由/降级不重试、非中文为主判定、译文清洗/校验、本地化回退、样式生命周期、设置页与测试钩子；未复制其外部翻译服务或完整 Remote 实现。
- 官方 Chat 的 reasoning slot/Factory 与设置页 slot 机制参考 `@deepseek-ai/dsh-client-ui-chat`、`@deepseek-ai/dsh-client-ui-plugin-manager`（MIT）。
- `host/retrieval.js`、设置 API、DSH 路由与 Client 设置页为本插件新增实现；无第三方运行时依赖。
- 本插件代码以 MIT 许可发布；完整许可与归属见 [LICENSE](LICENSE)。
- Index-Translate-9B 是第三方模型（Apache-2.0，IndexTeam 发布），不在本仓库内；下载、校验与部署记录属于本机运维，不随仓库分发。

## English overview

- **What**: a DeepSeek Harness plugin that translates expanded reasoning into Simplified Chinese. It only changes the displayed reasoning text; session content, model input and the main chat model are untouched. Target language is fixed to Simplified Chinese (no language picker).
- **Default privacy**: local-only chain `lmstudio/gemma-4-12b-it-qat → ollama/qwen3.5:0.8b` over loopback; `webAssist` off; no online provider configured.
- **Optional, explicit**: add DSH provider models (typically online APIs) via the settings page after configuring the provider and API key/account in DSH; keys stay in DSH and are never stored/returned by this plugin. Optionally enable global web-assisted retrieval: 0–2 short queries extracted from the reasoning text are sent to the configured DSH web search provider; no full text and no URL fetching; search failures fall back to plain translation (`webAssist.used=false`). The plugin does not implement or test the search provider itself.
- **Settings entry**: **Plugins → 中文思考 · 本地小模型 → 思考过程翻译设置** (English UI: **Plugins → Chinese Reasoning · Local Models → Reasoning translation settings**).
- **API**: `POST /cn-reason-local/translate` with `{text, targetLanguage?, sessionId?}` → `{ok, text, provider, model, elapsedMs, webAssist}`; optional `sessionId` only binds live-session DSH agent context for account-backed web search. `GET/POST /cn-reason-local/settings` reads `{config, available, capabilities}` and saves only `{routes, webAssist}` through DSH's `configEditor` into the profile patch.
- **Install**: DSH Plugins page (Git URL or local absolute path) or `dsh plugin --profile <profile> add link:<plugin-dir>` / `<git-url>`; use the bundled DSH CLI for the `desktop` profile. Refresh the page after installing; Host code changes need a restart.
- **Failure handling**: a failed fragment keeps its original text while already-translated and later fragments stay translated; manual "Retry" re-requests only the missing fragments. Requests within one page are queued one at a time so a slow local model does not cause queue-induced Host timeouts.
- **Verification**: `npm test` / `pnpm test` (host selftest 27, settings tests 9, retrieval tests 43, client core tests 64, live settings smoke 7/7); `npm run test:live` / `pnpm run test:live` is optional and needs a local model service. Real DSH Web test profile: settings page rendered/added/reordered/toggled/saved and persisted; DSH provider route verified against a local OpenAI-compatible mock; actual external online providers were **not** called; real DSH web search was **not** exercised (missing `DEEPSEEK_API_KEY`); Desktop `dsh-app://app` was not directly E2E-tested.
- **Known limits**: real external providers and real DSH search are not E2E-verified; provider system/developer-role compatibility varies; local DSH providers `ollama`/`lmstudio` are filtered from the DSH list (use local routes); settings page edits only routes and `webAssist` (timeouts, probe, prompt remain in the profile patch); `qwen3.8:27b` is opt-in only (cold load ~44 s).
- **License**: MIT (see [LICENSE](LICENSE)); package is `private: true` and installed from source/local link, not npm.
