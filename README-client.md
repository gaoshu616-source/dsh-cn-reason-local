# dsh-cn-reason-local · Client 端实现说明

> 范围：浏览器侧 `client/client.js`（单文件、无构建、无相对 import）。Host 契约见 [README-host.md](README-host.md)；安装、隐私矩阵与验证总览见 [README.md](README.md)。
> 目标：展开思考时，把主要为非中文的正文**显示**为简体中文；默认走本机模型，也可在设置页显式配置 DSH 在线路由与联网辅助检索。不写 Session、不改模型输入、不改 system prompt。

## 1. 文件清单

| 文件 | 作用 |
|---|---|
| `client/client.js` | 浏览器端插件模块：`window.__ModuleLoader__.load({ id, factory })`；locale 字典、样式、思考正文 slot、设置页 slot、语言判定、分片、同源 Host 请求、失败/重试/取消、设置读写与 HMR 恢复。 |
| `client/test/client-core.test.cjs` | Node 纯逻辑 + 轻量 React harness 测试（**64 项**）：模块契约、语言判定、分片与流式、结果校验、Host 请求（含可选 `sessionId`）、控制器（局部失败/继续/重试/队列）、`apply` 注册、样式、locale、设置纯逻辑/传输/UI（含能力警告、保存恢复）。不联网、不需要安装 DSH。 |
| `client/test/live-settings-smoke.mjs` | 真实 Host settings handler + 真实 Client 设置传输/恢复逻辑的冒烟（**7 项 PASS**）：临时 loopback 服务 + owner Peer/configEditor/discovery 桩；不需要本地模型、不改 profile。 |
| `client/test/live-host-smoke.mjs` | 可选真实链路冒烟：在临时 loopback 服务上挂真实 `host/index.js` translate handler，`client.js` 发真实同源 POST；需要本机至少一个本地模型服务（Ollama/LM Studio）。不在 CI 中运行。 |
| `README-client.md` | 本文件。 |

`package.json` 的 `dsh.client.platform = "web"`，`dsh.client.inject` 含 `@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-client-ui-chat`、`@deepseek-ai/dsh-client-ui-plugin-manager`、`@deepseek-ai/dsh-client-ui-settings`；`exports["./client"]` 指向 `./client/client.js`。

## 2. 架构与职责边界

```
思考正文展开（Chat 的 conversation.chat.reasoning.body slot）
  └─ client/client.js
       ├─ 判定“主要为非中文”→ 否则直接用官方 Factory，无工具栏、无请求
       ├─ 按空行/长度分片；仅翻译已完成的非中文分片
       ├─ 同源 POST /cn-reason-local/translate { text, targetLanguage:"zh-CN", sessionId? }
       │      └─ Host：认证栅栏 → 可选 webAssist → 按 routes 顺序尝试 local / dsh 路由
       └─ 用官方 conversation.chat.reasoning.content Factory 渲染译文

插件管理页（Plugins → 中文思考 · 本地小模型 → 思考过程翻译设置）
  └─ client/client.js 的 SettingsPage（slot plugins.bundle.config，key dsh-cn-reason-local）
       ├─ GET  /cn-reason-local/settings：当前 routes/webAssist/totalTimeoutMs、available、capabilities
       └─ POST /cn-reason-local/settings：仅 { routes, webAssist }；Host 经 DSH configEditor 写回 profile patch
```

- **浏览器只发同源相对路径请求**（`/cn-reason-local/translate`、`/cn-reason-local/settings`）；不写 host/port，不带任何自定义鉴权头，`credentials: "same-origin"`、`redirect: "error"`、`cache: "no-store"`。桌面 `dsh-app://app` 经协议转发时同样带会话 cookie。
- **Client 不做模型降级**：路由顺序、探测、单路由超时、总预算、失败升级全部由 Host 负责；Client 一次分片只发一个请求，收到 502 只把该分片标记失败并保留原文，继续其余分片，不自动重试。同一页面的多个翻译请求经模块级队列串行发送。
- **默认不出网**：源码中没有模型端点；默认配置下 Host 只访问 loopback。只有用户显式添加 DSH 路由或开启 `webAssist` 时，数据才会交给对应的 DSH provider / 搜索提供方。
- **只影响展示**：不注入 Session/远程写入服务，不读取或改写 Session 记录，不向模型上下文写入内容，不替换折叠状态的思考预览。
- **设置页只读写设置**：不显示、不发送 API Key；DSH 凭据由 DSH 管理；设置保存由 Host 完成，Client 只 POST `{routes, webAssist}`。

## 3. 浏览器模块契约与 `apply`

```js
window.__ModuleLoader__.load({
  id: "dsh-cn-reason-local",
  factory: (require) => {
    "use strict";
    const React = require("react");
    // ... 纯函数、组件、控制器、设置页 ...
    return { inject, apply }; // __internals 为不可枚举测试钩子
  },
});
```

| 项目 | 值 / 行为 |
|---|---|
| `id` | `dsh-cn-reason-local`（与 package name 一致） |
| `require` | **只** `require("react")`；用 `React.createElement`，不用 JSX；不 require 任何 `@deepseek-ai/*` 或相对模块 |
| factory 副作用 | 无：不碰 DOM、不 fetch、不注册 slot、不写全局 |
| 导出（可枚举） | `inject = ["slots", "locale"]`、`apply(ctx)`；`Object.keys(exports)` 恰为 `["inject","apply"]` |
| 测试钩子 | 不可枚举的 `__internals`，仅供 `client/test/` 读取纯函数/常量；插件加载器不会读取 |
| JS 语法 | 经典浏览器脚本：无 `import`/`export`；已用 Node 24 `--check` 验证 |

`apply(ctx)` 注册四项，全部由 `ctx.effect` / `ctx.slots.inject` 生命周期托管，卸载/HMR 时清理：

```js
ctx.effect(() => ctx.locale.register("dshCnReasonLocal", { en: TEXT_EN, zh: TEXT_ZH }),
           "dsh-cn-reason-local: locale");
ctx.effect(() => installStyles(), "dsh-cn-reason-local: styles");
ctx.slots.inject("conversation.chat.reasoning.body", () =>
  ctx.slots.register({
    name: "conversation.chat.reasoning.body",
    priority: 50,                    // < 官方 100
    locale: "dshCnReasonLocal",
    inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : undefined }),
  }, LocalReasoningBody));
ctx.slots.inject("plugins.bundle.config", () =>
  ctx.slots.register({
    name: "plugins.bundle.config",
    key: "dsh-cn-reason-local",
    locale: "dshCnReasonLocal",
  }, SettingsPage));
```

- **sessionId 注入**：DSH 通过 slot 的 `inject` 把当前会话 id 注入到 `LocalReasoningBody` 的 `sessionId` prop；组件把它放进 ref 并传给 `translateViaHost`。仅在非空时随请求发送；**只用于** Host `webAssist` 搜索绑定 live 会话 agent 的发起上下文，不参与翻译内容。无 sessionId 时请求不含该字段（Host 仍可对 API Key 型搜索提供方执行检索）。
- **样式**：`<style data-plugin="dsh-cn-reason-local" data-plugin-css="dsh-cn-reason-local/styles">`；`installStyles()` 返回清理函数，`ctx.effect` 卸载时移除。
- **设置页 slot**：`plugins.bundle.config` 以包名 `dsh-cn-reason-local` 为 key；`ctx.slots.inject` 会等待 slot 出现，因此 `dsh.client.inject` 必须包含插件管理页所需客户端包。
- **注意**：`inject` 里的 `"locale"` 是 Cordis 服务名；`dsh.client.inject` 列的是需要先加载的客户端包，两者含义不同。

### 3.1 常量（全部集中在 `client.js` factory 顶部）

| 常量 | 默认值 | 说明 |
|---|---|---|
| `PACKAGE_ID` | `"dsh-cn-reason-local"` | 模块 id；style 的 `data-plugin` 也用它 |
| `SLOT_NAME` | `"conversation.chat.reasoning.body"` | 被替换的 single slot |
| `CONTENT_FACTORY` | `"conversation.chat.reasoning.content"` | 复用的官方 Markdown Factory |
| `SLOT_PRIORITY` | `50` | 必须 < 100；官方 `DefaultReasoningBody` 为 100 |
| `LOCALE_NS` | `"dshCnReasonLocal"` | 本插件 locale 命名空间 |
| `TRANSLATE_ENDPOINT` | `"/cn-reason-local/translate"` | 同源翻译路由 |
| `SETTINGS_ENDPOINT` | `"/cn-reason-local/settings"` | 同源设置路由 |
| `SETTINGS_PAGE_SLOT` / `SETTINGS_PAGE_KEY` | `"plugins.bundle.config"` / `"dsh-cn-reason-local"` | 设置页 slot 与 key |
| `TARGET_LANGUAGE` | `"zh-CN"` | 目前唯一目标语言；不提供语种选择 |
| `CLIENT_REQUEST_TIMEOUT_MS` | `90000` | 单个翻译分片的客户端安全超时（兜底；Host 默认总预算 40 s + 检索最多 8 s；profile 可调大总预算但需保留余量） |
| `SETTINGS_REQUEST_TIMEOUT_MS` | `15000` | 设置 GET/POST 的客户端超时 |
| `SETTINGS_VERIFY_TIMEOUT_MS` | `5000` | 保存后重新 GET 校验的单次超时 |
| `SETTINGS_VERIFY_DELAYS_MS` | `[0, 300, 900, 1800]` | 保存后/失败后重新 GET 的延迟序列 |
| `MAX_TEXT_CHARS` | `1500` | 单分片 UTF-16 上限；远低于 Host 的 8000 |
| `MIN_FOREIGN_UNITS` | `2` | 判“主要为非中文”的最少外文单位数 |
| `STYLE_ID` | `"dsh-cn-reason-local/styles"` | 样式标签标识 |
| `ROUTE_KIND_LOCAL` / `ROUTE_KIND_DSH` | `"local"` / `"dsh"` | 路由类型 |

路由、模型、端点、超时预算不在 Client 常量里：它们属于 Host 配置；Client 只消费 Host 返回的 `provider`/`model`/`elapsedMs` 与 `config`/`available`/`capabilities`。

## 4. 思考正文 Slot 与 DOM 状态

官方 Chat 在 `assistant-step` 内声明 `conversation.chat.reasoning.body`（single、session 作用域），仅展开时渲染 body slot。本插件 `LocalReasoningBody` 收到 `text`、`running`、`renderFactorySlot`、`t`、`sessionId` 等 props：

- **整段主要为中文时**：直接 `renderFactorySlot("conversation.chat.reasoning.content", { text, running, labels })`，不显示工具栏、不发请求。
- **整段非中文为主时**：渲染工具栏（`查看原文`/`查看译文`、spinner、失败文案 + `重试`）与 Factory 内容；把 `text` 参数换成“译文 + 原文尾段”的显示串。
- **Markdown labels**：传入完整 `MarkdownLabels`（复制/已复制/代码块/自动换行/不换行/脚注），中英文在 `dshCnReasonLocal` 命名空间提供，不依赖 Chat 的命名空间。
- **Factory 缺失/抛错**：退回 `div.dsh-cn-reason-plain` 纯文本；正常路径不会走到。

工具栏容器上的诊断属性：

| 属性 | 取值 | 含义 |
|---|---|---|
| `data-cn-reason-local` | `"true"` | 本插件渲染的 body 包装 |
| `data-translation-state` | `"ready"` / `"pending"` / `"failed"` | 当前状态 |
| `data-translation-view` | `"translated"` / `"original"` | 当前视图 |
| `data-translation-provider` / `-model` | Host 返回的 `provider` / `model` | 最近一次成功译文 |
| `data-translation-elapsed-ms` | 毫秒数字串 | Host 返回的 `elapsedMs` |
| `data-translation-error` | 错误码（仅失败时） | 如 `TRANSLATION_FAILED`、`http-403`、`timeout`、`invalid-output` |

按钮为原生 `<button type="button">`；spinner 为 `role="status"` + `aria-label`；无自定义 auth、无 `dangerouslySetInnerHTML`、无 `eval`。

## 5. 同源 Host 请求契约

### 5.1 翻译请求

```http
POST /cn-reason-local/translate HTTP/1.1
Content-Type: application/json
Cookie: <浏览器/桌面会话 cookie，自动携带>
```

```json
{ "text": "Let me check the current implementation of parseArgs.", "targetLanguage": "zh-CN", "sessionId": "session-..." }
```

- 由 `fetch(endpoint, { method: "POST", credentials: "same-origin", cache: "no-store", redirect: "error", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, targetLanguage, ...(sessionId ? { sessionId } : {}) }), signal })` 发出。
- **没有** `Authorization`/`Bearer`/自定义头。
- `text` 由分片保证 ≤1500 UTF-16；Host 上限 8000、请求体 64 KiB。
- 每个“已完成且非中文为主”的分片发一次请求；一个展开的思考 body 内部串行；同一页面的多个展开 body 通过模块级队列逐个发送（同一时刻最多 1 个插件翻译请求在途），避免慢速本地模型排队导致 Host 超时。
- `sessionId`：可选；trim 后非空才发送；只用于 Host `webAssist` 搜索的 live 会话发起上下文。

**成功（200）**

```json
{ "ok": true, "text": "让我检查一下 `parseArgs` 的当前实现。", "provider": "ollama", "model": "qwen3.5:0.8b", "elapsedMs": 126, "webAssist": { "requested": false, "used": false } }
```

- Client 只依赖 `ok === true` 与 `text`；`provider`/`model`/`elapsedMs` 用于展示与诊断；`webAssist` 当前不参与 Client 渲染（供调试/集成使用）。
- Host 对空/纯空白文本返回 `{ok:true,text:"",provider:"",model:"",elapsedMs:0}`；本插件不会对空白分片发请求。

**失败映射**

| Host 返回 / 情况 | Client 错误码 | UI |
|---|---|---|
| `502 {ok:false,error:"TRANSLATION_FAILED"}` | `TRANSLATION_FAILED` | 该分片保留原文，其余分片继续；失败文案 + 重试 |
| `400 BAD_REQUEST` / `413 TEXT_TOO_LONG` / `413 PAYLOAD_TOO_LARGE` / `415 UNSUPPORTED_MEDIA_TYPE` | 对应 `error` 字符串 | 同上 |
| `401`/`403` 空 body（认证/Origin 栅栏） | `http-401` / `http-403` | 同上 |
| 其它非 2xx 或无 JSON | `http-<status>` / `network` / `parse` | 同上 |
| 网络错误/连接被拒绝 | `network` | 同上 |
| 客户端 90 s 安全超时 | `timeout` | 同上 |
| 200 但 `ok:false` / `text` 非法（空、回显原文、非中文为主） | `TRANSLATION_FAILED` / `invalid-output` | 同上 |
| 组件卸载/折叠触发 abort | `aborted`（不外显） | 请求被取消 |

**结果校验**（`isValidTranslation`）：清洗（去首尾空白、`<think>...</think>`、整段代码围栏、“译文：/Translation:”前缀）后必须非空、不等于原文、含至少一个汉字、且译文本身不是“非中文为主”；否则 `invalid-output`。这是对 Host 校验的补充防线。

**超时**：客户端 90 s 是整段请求的兜底，不是模型级超时。Host 默认每条 local 路由 15 s、DSH 路由 30 s、全链 40 s、联网检索另最多 8 s；正常情况下 Host 会先返回。若 profile 把总预算/单路由调大（例如慢速 6700 XT 上的 9B），需保证 `totalTimeoutMs + 8 s + 余量 < 90 s`。Client 不自动重试，也不会在 502 后自行换路由；某分片失败后其余分片仍继续。

**为什么不需要 CORS/CSP 额外配置**：请求是同源相对路径，不触发预检；不需要把 loopback 端口加入 `connect-src`；`redirect:"error"` 防止跳转到其它源；样式通过 `<style>` 注入（官方插件同样方式）。

### 5.2 设置请求

- `GET /cn-reason-local/settings`：同源、`credentials:"same-origin"`、无自定义头、15 s 超时；成功返回规范化后的 `{config, available, capabilities}`。
- `POST /cn-reason-local/settings`：body **严格**为 `JSON.stringify({ routes, webAssist })`；不包含 `apiKey`、`totalTimeoutMs` 或其他字段；15 s 超时。
- 设置错误码同样映射为 `http-<status>`/`network`/`parse`/超时/`aborted`；Host 的 `{ok:false,error}` 会作为 `code` 抛出（如 `SETTINGS_UNAVAILABLE`、`SETTINGS_NOT_SAVED`、`BAD_REQUEST`），400 的 `message` 作为 `detail` 展示。

## 6. 分段与流式策略

分片函数 `reasoningFragments(text, running, maxTextChars)` 改写自官方 MIT 包 `@deepseek-ai/dsh-experimental-client-ui-cot-translation`，保留精确空白与 UTF-16 代理对处理，并增加非中文过滤与 Host 传输。

1. 以 Markdown 空行（`\r?\n(?:[\t ]*\r?\n)+`）切分段落；每段保留自己的精确空白后缀 `suffix`。
2. 段落超过 `MAX_TEXT_CHARS`（1500）时在空白处切块；不拆代理对；每块 `complete: true`。
3. 流式时（`running: true`）最后一段（以及未达切分上限的尾部）标记 `complete: false`；**只有 `complete` 的分片才会被翻译**，正在增长的尾段保持原文。
4. `running` 变为 `false` 或出现空行后，尾段变为 `complete`，随即入队翻译。
5. 纯空白分片不请求；分片级再判定一次“主要为非中文”，中文分片保留原文。
6. 每个展开的 body 一个 `ReasoningTranslation` 控制器：
   - 串行：最多 1 个在途请求；新完成分片排队。
   - 全页队列：`enqueueTranslation()` 把不同 body 的请求也逐个发送，避免同时挤进只有一个生成槽的本地 Ollama；失败不阻塞后续任务。
   - 缓存：`Map<原文分片, {text, provider, model, elapsedMs}>`；同一分片在一次展开中只翻译一次；仅挂载期存在。
   - 更新：流式 `text`/`running` 变化时重新分片、`emit` 并继续处理新完成分片（即使之前有失败分片）。
   - 失败：该分片保留原文并记入 `skipped`，继续后续分片；`failed/errorCode` 保留到手动 `retry()`、失败分片被新文本替换或成功。`retry()` 只重试未缓存分片（包括失败分片）；仍不自动重试。
   - 取消：`dispose()` 中止在途 fetch；之后结果被忽略。
7. 渲染合成：`fragments.map(f => (f.complete && cache.has(f.text) ? cache.get(f.text).text : f.text) + f.suffix).join("")`。

示例（流式）：`t0` 只有未完成尾段（原文）；`t1` 第 1 段完成（译文 1 + 原文尾段）；`t2`（`running=false`）两段都完成（两段译文）。

## 7. 语言判定策略

`isMostlyNonChinese(text)` 在**去代码/URL/HTML/数学公式后的散文**上统计：

1. 剥离：``` / ~~~ 围栏代码（含未闭合）、行内代码、`$$…$$` / `$…$` / `\(...\)` / `\[...\]`、链接 URL（保留链接文字）、图片、裸 URL、HTML 标签。
2. 计数：汉字逐字；假名、谚文逐字；拉丁词（连续拉丁字母）与其它文字（西里尔/希腊/阿拉伯等）按连续词。
3. 判定：`foreign = latinWords + otherWords + kana + hangul`；`foreign >= 2 && foreign > han` 时为“主要为非中文”。
4. 整段与分片使用同一判定：整段中文为主 → 无工具栏、无请求；整段非中文为主 → 工具栏 + 分片过滤。

示例：英文句/长英文技术段/日韩俄文/`Next steps` → 翻；纯中文/中文夹英文技术词（汉字多数）/`OK`/纯代码/纯 URL/纯数学 → 不翻。

已知局限：启发式不是语言识别服务；中文夹大量英文技术词可能被翻，英文引用大段中文可能不翻；代码块/行内代码/URL/公式内部英文不触发；繁体按中文处理、不做简繁转换；日文汉字比例极高且假名很少的片段可能漏翻；四空格缩进代码块未剥离；折叠预览仍显示原文。

## 8. 设置页（`plugins.bundle.config`）

### 8.1 入口与能力

- **入口**：侧栏 **Plugins（插件）** → 已安装插件 **中文思考 · 本地小模型** → 页面内 **思考过程翻译设置**（英文界面：**Plugins → Chinese Reasoning · Local Models → Reasoning translation settings**）。
- 设置页组件由本插件注册到 `plugins.bundle.config`（key `dsh-cn-reason-local`），显示在插件管理页的组合包详情中；目标语言固定 `zh-CN`，没有语种选择。
- 依据 Host GET 返回的 `capabilities` 显示警告（固定顺序 `web`、`llm`、`configEditor`）：
  - `web=false`：不能把 `webAssist` 打开；若当前已为 `true`，仍可关闭。
  - `llm=false`：不能添加 DSH 路由；已有 DSH 路由仍显示但不会生效。
  - `configEditor=false`：不能在此保存；`Save` 禁用，提示改为编辑 profile 的 `cordis.patch.yml`；`Reload` 仍可用。
  - 警告文案里的“当前会话”实际对应 Host 能力快照（`capabilities`）。

### 8.2 页面内容与操作

- **路由列表（按顺序尝试）**：每行显示徽标（本地/DSH 在线）、`provider / model` 标签、元信息（本地 `api · baseURL`，DSH `DSH 提供方`）、`上移`/`下移`/`移除` 按钮；首行不能上移、末行不能下移；列表为空时提示至少保留一条。
- **添加本地模型**：下拉来自 `available.local`（LM Studio / Ollama 自动发现），只列出尚未加入的模型；`添加` 追加到末尾。
- **添加 DSH 在线模型**：提供方下拉来自 `available.dsh`，模型下拉随提供方联动；只列出尚未加入的组合；`添加` 受 `llm` 能力约束。页面固定说明：“DSH 在线模型与 API Key 在 DSH 的模型设置/凭据中配置；本插件不保存任何 API Key。注意：DSH 在线路由会把待翻译的思考原文发送给对应提供方，请只选择你信任的提供方。”
- **联网辅助检索**：全局复选框 + 隐私提示（只发送从思考文本提取的短查询给 DSH 网页搜索提供方，不发送完整原文）。开启/关闭需保存后生效。
- **Host 总超时预算**：只读显示 `totalTimeoutMs`（来自 GET，默认 40000；以当前 profile 配置为准），不可在页面编辑。
- **保存/重新载入**：仅有未保存修改且允许保存时 `Save` 可点；`Reload` 重新 GET。显示未保存状态、保存/载入错误、成功提示（`saved` / `savedAfterRecovery`）。
- **编辑范围**：只编辑路由列表与 `webAssist`；单路由 `timeoutMs`/`maxTokens`/`temperature`/`numCtx`、`totalTimeoutMs`、`probe`、`systemPrompt` 等仍在 profile patch 配置。GET 返回的既有路由可选字段在保存时原样保留；新增本地/DSH 路由使用 Host 默认值。

### 8.3 保存流程与 HMR 恢复

`saveSettingsWithRecovery(desired, options)`：

1. 先做客户端校验（`validateSettingsDraft`：路由完整、无重复、至少一条、`webAssist` 为布尔）；无效时**不发任何请求**，显示本地化错误。
2. 发送 POST `{routes, webAssist}`。
3. POST 成功：短重试 GET 以取得服务端规范化后的状态；若刷新失败/仍是旧值，不否定 POST 成功（返回 `settings:null`，页面把当前草稿视为已保存基线）。成功提示 `saved`。
4. POST 失败/被 HMR 丢响应：按 `[0, 300, 900, 1800]` ms 延迟重新 GET 并比较 `desired` 与当前配置（`settingsApplied`）；只要有一次读到已生效即视为保存成功（`recovered:true`，提示 `savedAfterRecovery`），否则抛出原始 POST 错误并保留草稿。明确的 4xx 只做一次立即 GET 确认，不做延迟重试；传输错误/超时/5xx/响应丢失走完整延迟序列。
5. `signal` 中止时以 `aborted` 拒绝。

（`settingsApplied` 比较路由数量、顺序、kind、`webAssist` 与路由字段；`apiKey` 与派生字段不参与。`settingsEqual` 用于 dirty 判断，同样忽略 `apiKey`/派生字段。）

### 8.4 设置页 DOM 状态（E2E 可用）

| 属性/选择器 | 含义 |
|---|---|
| `[data-cn-reason-local-settings="true"]` | 设置页根节点 |
| `data-settings-state` | `loading` / `ready` / `saving` / `save-error` / `load-error` / `saved` |
| `data-settings-dirty` | `"true"` / `"false"` 未保存修改 |
| `data-settings-load-error`、`data-settings-error="load"/"save"` | 错误区域 |
| `data-settings-notice` | `saved` / `savedAfterRecovery` |
| `[data-settings-section="routes"/"add-local"/"add-dsh"/"web-assist"]` | 各区块 |
| `[data-route-kind]`、`[data-route-index]`、`[data-route-provider]`、`[data-route-model]` | 路由行 |
| `[data-route-action="up"/"down"/"remove"]` | 行操作按钮 |
| `[data-add-local-select]`、`[data-add-local]` | 添加本地模型 |
| `[data-add-dsh-provider]`、`[data-add-dsh-model]`、`[data-add-dsh]` | 添加 DSH 模型 |
| `[data-web-assist]`、`[data-web-assist-warning]`、`data-web-assist-enabled` | 联网检索开关与隐私提示 |
| `[data-capability-warnings]`、`[data-capability-missing="web"/"llm"/"configEditor"]` | 能力警告 |
| `[data-settings-timeout]` | 只读超时预算 |
| `[data-save-settings]`、`[data-reload-settings]` | 保存/重新载入 |

### 8.5 设置页纯逻辑（`__internals` 可测）

`routeKindOf`、`normalizeRoute`、`normalizeSettingsConfig`、`configToDraft`、`normalizeAvailable`、`normalizeCapabilities`、`capabilityWarnings`、`canSaveSettings`、`canAddDshRoutes`、`canEnableWebAssist`、`makeLocalRoute`、`makeDshRoute`、`appendRoute`、`moveRoute`、`removeRoute`、`routeIdentity`、`findRouteIndex`、`serializeRoutes`、`serializeSettingsPayload`、`settingsEqual`、`settingsApplied`、`validateSettingsDraft`、`routeDisplayLabel`、`routeDisplayMeta`、`resolveLocalSelection`、`resolveDshSelection`、`normalizeSettingsResponse`、`settingsErrorCode`、`settingsErrorDetail`、`describeSettingsError`、`settingsNoticeText`、`fetchSettings`、`postSettings`、`saveSettingsWithRecovery`、`SettingsPage`。

## 9. 展示、失败与重试

- 默认视图：译文视图。已完成且非中文的分片显示译文，其余保持原文，随分片完成逐步替换。
- “查看原文 / 查看译文”常显；切换不取消在途请求，也不重复发请求（缓存复用）。
- 翻译中显示 spinner；工具栏不阻塞查看原文。
- 失败（任何错误码）：只让失败分片保留原文，已译分片和后续分片仍显示译文；工具栏显示失败文案 + `重试`。失败后不自动重试该分片，但流式新完成的文本会继续翻译；新文本替换掉失败分片后，失败状态自动清除。
- `retry()` 清除失败状态后只请求尚未成功翻译的分片（包括失败分片）；仍走同一个 Host 路由，并由全页队列逐个发送；再次失败再次保留原文，没有自动重试循环。
- 折叠/卸载：`dispose()` 中止在途 fetch；之后到达的响应/错误被忽略；重新展开新建控制器。
- 中文为主：无工具栏、无请求，直接 Factory 渲染原文。
- `t` 不可用：所有 UI 文案与 Markdown labels 回退中文；`t` 抛错/返回键名/返回空串同样回退。
- Provider 提示：译文就绪后按钮 `title` 形如 `翻译模型 · ollama · qwen3.5:0.8b`（英文为 `Model · ...`）；`failed` 为“有片段未能翻译，已保留原文”、`translating` 为“正在翻译思考内容”，不再写死“本地”，因此 DSH 在线路由也能正确显示。实际 provider/model 以 `data-translation-provider` / `data-translation-model` 与 `title` 后半段为准。

## 10. 本地化

- 命名空间：`dshCnReasonLocal`；`ctx.locale.register("dshCnReasonLocal", { en: TEXT_EN, zh: TEXT_ZH })`。
- 思考正文键：`original`、`translation`、`retry`、`failed`、`translating`、`localProvider`、`copy`、`copied`、`codeTitle`、`wrap`、`unwrap`、`footnotes`。
- 设置页新增键：`settingsTitle`、`settingsIntro`、`routesTitle`、`routesHint`、`routesEmpty`、`badgeLocal`、`badgeDsh`、`moveUp`、`moveDown`、`remove`、`add`、`addLocalTitle`、`addLocalHint`、`addLocalEmpty`、`allLocalAdded`、`addDshTitle`、`dshNote`、`addDshEmpty`、`allDshAdded`、`dshProviderLabel`、`dshModelLabel`、`webAssistTitle`、`webAssistLabel`、`webAssistPrivacy`、`capabilityWeb`、`capabilityLlm`、`capabilityConfigEditor`、`save`、`saving`、`reload`、`loading`、`unsavedChanges`、`saved`、`savedAfterRecovery`、`loadFailed`、`saveFailed`、`validationInvalidRoute`、`validationDuplicateRoute`、`validationEmptyRoutes`、`validationInvalidWebAssist`、`timeoutLabel`、`timeoutHint`。
- 中英字典键完全一致（测试断言）；新增隐私/API Key 提示在两种语言中均存在（测试断言）。
- slot 注册时传 `locale`；组件通过 props 收到本命名空间的 `t`；缺失/异常时 `makeT` 回退 `TEXT_ZH`。语言切换时文案即时更新，控制器/已缓存译文不重启。

## 11. 资源清理与安全边界

- 控制器/`AbortController` 只挂在组件实例；`requestJson` 每次请求创建子控制器并在 `finally` 清理 `setTimeout`/abort 监听；无模块级定时器/DOM 引用。
- 设置页在卸载时中止所有在途读取/保存请求；`savingRef`/`mountedRef` 防止竞态与卸载后写状态。
- 不写 `localStorage`/`sessionStorage`/IndexedDB/文件；不注册全局变量；factory 无副作用；`__internals` 仅测试可见。
- 不使用 `eval`/`new Function`/`innerHTML`；无第三方请求；源码安全测试断言无 `127.0.0.1`/`localhost`/`:11434`/`:1234`/`Authorization`/`Bearer` 等模型端点或鉴权头（`/cn-reason-local/...` 同源路径除外）。
- `redirect:"error"`、`credentials:"same-origin"`、`cache:"no-store"`。
- 不修改 Session/模型输入；设置页只 POST `{routes, webAssist}`，从不发送 `apiKey`。
- 收到 401/403 只映射错误码，不尝试绕过或自组凭据。

## 12. 测试与验证证据

环境：Windows，Node v24.21.0（DSH 自带 Node），2026-12-18（Asia/Shanghai）。命令在插件根目录运行。

### 12.1 语法检查

```powershell
node --check client/client.js
node --check client/test/client-core.test.cjs
```

均退出 0；`client.js` 为经典浏览器脚本，不使用 `import`/`export`。

### 12.2 纯逻辑 / 组件 harness 测试（64/64 通过）

```powershell
node --test client/test/client-core.test.cjs
```

结果（2026-12-20 最新代码）：`tests 64 / pass 64 / fail 0`，约 1.0 s。

覆盖点：

- 浏览器模块契约：`id`、factory 仅 require `react`、导出仅 `inject`/`apply`、factory 期间不 fetch；源码安全断言；常量与 Host 契约；`apply` 注册 locale/styles/body slot/settings slot，body slot 的 `inject(sessionId)` 映射正确；
- 语言判定、分片/流式、精确空白还原、代理对、1500 上限；
- 结果清洗/校验；Host 请求 URL/方法/credentials/cache/redirect/头/body、成功映射、502 不自动重试、错误映射、超时/取消、可选 `sessionId` 只转发非空值；
- 控制器状态机、取消、失败粘滞、单分片失败后继续、手动重试、全页翻译队列；Host mock 集成；
- 视图选择、locale 回退、Markdown labels/Factory 复用、样式注入/复用/移除；
- 设置纯逻辑：kind/路由归一化（保留可选字段、去除 apiKey/派生字段）、`webAssist` 严格布尔、`totalTimeoutMs` 可选、无效路由丢弃、字符串键列表；add/move/remove 不可变与精确性；identity 忽略可选参数；标签/候选选择；available/capabilities 严格归一化；序列化严格 `{routes, webAssist}`、永不含 apiKey；dirty/verify 比较；草稿校验；错误文案；设置页新增中英键与隐私/API Key 提示；
- 设置传输：`fetchSettings` GET、`postSettings` 严格 body、错误映射；`saveSettingsWithRecovery` 成功刷新、POST 被丢后延迟 GET 恢复、5xx 可恢复、4xx 只验证一次、POST 成功后刷新失败仍信任成功、无效草稿不发请求、取消；
- 设置 UI harness（6 项）：加载/添加本地与 DSH/上移下移/开关 `webAssist`/保存/移除/重载；能力警告禁用添加 DSH/保存/打开 `webAssist`（关闭仍允许）；保存失败保留草稿并重读；HMR 丢响应显示 `savedAfterRecovery`；删除最后一条阻止保存；首次加载失败显示错误与重载按钮并可恢复。

### 12.3 设置链路冒烟（真实 Host handler，7/7 PASS）

```powershell
node client/test/live-settings-smoke.mjs
```

该脚本在 `127.0.0.1:0` 临时服务上挂真实 `createSettingsHandler`（临时 owner Peer、内存 config editor、注入 discovery 列表），由真实 `client.js` 的 `fetchSettings`/`postSettings`/`saveSettingsWithRecovery` 驱动。**不安装插件、不需要本地模型、不访问外部网络。** 结果：

```text
PASS 1: fetchSettings GET normalizes real Host data; apiKey omitted
PASS 2: POST {routes,webAssist} saved through real Host; apiKey never sent; route options preserved
PASS 3: reload GET returns server-normalized routes and available metadata resolves labels
PASS 4: reordered existing routes with optional fields round-trip cleanly
PASS 5: Host 400 validation detail surfaces via client (4xx verified once, not applied)
PASS 6: empty route list rejected client-side with localized message
PASS 7: HMR-dropped POST response recovered by re-GET verification against real Host
live-settings-smoke: OK
```

### 12.4 真实链路冒烟（可选，需本机模型）

```powershell
node client/test/live-host-smoke.mjs
```

用真实 `host/index.js` translate handler 与真实 `client.js` 发出同源 POST；以临时 owner Peer（允许）与无 Peer（403）两种场景模拟 DSH 0.3 准入结果。本次运行（本机 Ollama 可用、LM Studio 未运行）输出：`provider=ollama, model=qwen3.5:0.8b`、`elapsedMs≈117`；无 Peer 拒绝映射 `http-403`；`live-host-smoke: OK`。

### 12.5 真实 DSH Web 测试 profile（2026-12-18）

在隔离 `DSH_HOME` 的 `web` profile（独立端口）中：

- **设置页**：侧栏 Plugins → 中文思考 · 本地小模型 → 页面渲染“思考过程翻译设置”；添加本地 `ollama/index-translate:9b`；将其上移到 DSH 路由之前；开启 `webAssist`；点击保存后显示“设置已保存”；Host GET 确认 `routes`/`webAssist` 已持久化；随后真实翻译命中 `ollama/index-translate:9b`。
- **DSH 提供方路由**：用一个指向本机 OpenAI 兼容 mock（`127.0.0.1:18080`）的测试 provider 验证成功；mock 记录显示翻译系统提示以 `developer` role 发送、用户原文、`reasoning_effort: "none"` 与 DSH 添加的 `Authorization` 头。**真实外部在线 provider 未被调用。**
- **联网检索**：测试 profile 缺少 `DEEPSEEK_API_KEY`，**真实 DSH 搜索未被触发**；查询提取、上下文注入、搜索失败回退与 `agents.withInitiator` 上下文由单元测试覆盖。新增的 `sessionId`/initiator 接线用于让 desktop 的账号型 `deepseek-search-api` 在 live 会话中解析登录态，**尚未在真实搜索 E2E 中验证**。
- **更早的真实浏览器思考翻译 E2E**：展开真实推理块后 `[data-cn-reason-local="true"]` 出现，译文以 `provider=ollama, model=qwen3.5:0.8b` 分片显示；因 27B 生成过慢，测试在 `pending` 时停止，未等到 `ready`，也未在真实页面点击“查看原文”或触发失败重试。

### 12.6 尚未验证（客户端相关）

- Desktop `dsh-app://app` 窗口内设置页保存与思考翻译（Web 测试 profile 已覆盖主要链路）。
- 真实页面中最终 `ready` 完成态、按钮点击切换、失败/重试展示、locale 实时切换、卸载/HMR 后的视觉刷新。
- 真实外部 DSH provider、真实 DSH 搜索/账号型搜索、历史非 live 会话的 `sessionId` 行为。
- 真实流式长思考下多分片并发与设置页 HMR 丢响应的真实浏览器表现（单测/冒烟已覆盖逻辑）。
- 多展开并发：同一页面内通过模块级队列串行；不同页面/标签之间不共享队列（未做跨页面/Host 级限流）。

## 13. 回滚 / 停用

- **停用/卸载插件**：slot/locale/样式/控制器随之清理，官方 `DefaultReasoningBody` 恢复；Host 路由与设置页撤下。无 Client 侧持久化数据。
- **设置持久化**：设置页保存会改写 profile 的 `cordis.patch.yml` 中 `cn-reason-local` 的 `config`（`routes`/`webAssist`）。回滚设置请恢复备份的 profile patch，或在插件设置页把路由/开关改回；卸载插件后若 profile 中仍留有 `cn-reason-local` 覆盖项，可按需删除。通用回滚步骤见根 README 的“卸载与回滚”一节；本机备份与开发机记录不随仓库分发。
- 仅调 Client 常量（`MAX_TEXT_CHARS`、`CLIENT_REQUEST_TIMEOUT_MS`、`MIN_FOREIGN_UNITS`、`SLOT_PRIORITY` 等）需修改 `client/client.js` 并重新加载模块（刷新页面；客户端模块清单变更可能需要重启）。Host/Client 源码改动不会仅凭保存文件自动热重载，需要触发 profile 重新组合或重启 Host；只改 profile patch 的 Config 可 HMR。

## 14. 来源与许可

- 分片函数与“单一 slot + Content Factory + 查看原文/译文 + 失败重试”的展示骨架改写自 **`@deepseek-ai/dsh-experimental-client-ui-cot-translation`**（MIT，DSH 0.2.1-rc.5）；改写包括：同源 Host 路由、Host 侧路由/降级/重试（Client 不重试）、非中文为主判定、结果清洗/校验、本地化回退、样式由 `apply` 注入、`resolveReasoningView` 纯函数化、设置页与 `__internals` 测试钩子。
- 官方 `DefaultReasoningBody` / `ReasoningContent` / `renderFactorySlot` 与 `conversation.chat.reasoning.body` slot 文档来自 `@deepseek-ai/dsh-client-ui-chat`（MIT）；设置页 slot 机制参考 `@deepseek-ai/dsh-client-ui-plugin-manager`（MIT）。本插件只做替换注册、Factory 调用与 slot 注册，未复制其实现。
- 本插件为 MIT 兼容实现；无第三方运行时依赖（React 由框架提供）。完整许可见 [LICENSE](LICENSE)。

## 15. 快速参考（TL;DR）

- 入口：`client/client.js`；模块 id `dsh-cn-reason-local`；导出 `inject = ["slots","locale"]`、`apply`。
- 注册：`conversation.chat.reasoning.body`（priority 50，`inject` 绑定 sessionId）；`plugins.bundle.config`（key `dsh-cn-reason-local`）。
- 请求：同源 `POST /cn-reason-local/translate`，body `{text, targetLanguage:"zh-CN", sessionId?}`；`credentials:"same-origin"`、无 auth 头、`redirect:"error"`。
- 响应：200 `{ok:true,text,provider,model,elapsedMs,webAssist?}`；失败 502 `{ok:false,error:"TRANSLATION_FAILED"}`（及 400/401/403/413/415）。
- 分片：1500 UTF-16，空行段落 + 长段切分；流式尾段不翻；每 body 串行、单在途，全页请求经队列串行，挂载期缓存；分片失败只保留该分片原文并继续后续。
- 判定：去代码/URL/数学后，外文单位 ≥2 且多于汉字才翻。
- 设置：入口 **Plugins → 中文思考 · 本地小模型 → 思考过程翻译设置**；GET/POST `/cn-reason-local/settings`；只发 `{routes, webAssist}`，永不含 API Key；保存遇 HMR 丢响应时重新 GET 校验。
- 超时：Client 90 s 兜底；Host 默认 local 15 s / DSH 30 s / 全链 40 s / 检索 8 s。
- 运行测试：`node --test client/test/client-core.test.cjs`（64 项）；`node client/test/live-settings-smoke.mjs`（7 项）；可选 `node client/test/live-host-smoke.mjs`（需本地模型）。
