# Changelog

本文件记录 `dsh-cn-reason-local` 的主要变更。版本号与 [package.json](package.json) 一致；本项目不发布到 npm，通过仓库/Git 源或本地 link 安装。

## [0.3.0] — 2026-12-20

适配 DSH **0.3.0-rc.4**；修复 DSH 自动升级后所有翻译请求在到达模型前就被旧认证栅栏判为 503 的问题。

### Fixed

- **DSH 0.3 路由认证迁移**：DSH 0.3 移除了 `ctx.connection.requestRejection`、`connection` 服务注入与 `BrowserAuth`。旧 Host handler 因 `connection.requestRejection` 不存在而把每个请求都回 `503`，且不触达上游模型，表现为“升级后直接不能翻译”。
  - 两个路由现在以 `auth: 'required'` 注册；DSH 0.3 WebServer 在进入 handler 前完成 Host/Origin 与浏览器认证，并把准入 `Peer` 作为第三个参数传入。
  - handler 只接受 `peer.principal.kind === 'owner'`；Peer 缺失/非 owner 在方法/Content-Type/body 校验前返回 403 空 body。`inject` 缩减为 `['webServer']`。
  - 未改变任何本地模型路由；`index-translate:9b@11435`、超时/队列/局部失败逻辑保持 0.2.1 的行为。
- **测试/冒烟迁移**：Host 自测与 settings/live-host/live-settings 冒烟改为 owner/non-owner Peer 模型，并断言路由的 `auth: 'required'` 与缺失/非 owner Peer 的 403；27/9/43/64 与 7/7 全部通过。

### Changed

- `package.json` 增加 `"engines": { "dsh": "^0.3.0-rc.4" }`；版本 0.2.1 → **0.3.0**。
- **DSH 0.2.x 不再受支持**（其 `ctx.connection.requestRejection` 与 DSH 0.3 的 `auth`/`Peer` 模型不兼容）。文档、安全模型与测试说明同步到 DSH 0.3.0-rc.4。
- 路由认证文档更新：未认证由 DSH WebServer 拒绝（401/403）；handler 的 owner Peer 检查单独返回 403；旧 `connection` 不可用 503 路径移除。

### Verification

- `node host/selftest.mjs` 27/27；`host/settings.test.mjs` 9/9；`host/retrieval.test.mjs` 43/43；`client/test/client-core.test.cjs` 64/64；`client/test/live-settings-smoke.mjs` 7/7；`client/test/live-host-smoke.mjs` 通过（真实 Ollama 0.8B 翻译成功 + 非 owner 403 映射 `http-403`）。
- 运行中的 DSH 0.3.0-rc.4：`dsh-cn-reason-local` 插件行为 `fiberPhase=active`；`conversation.chat.reasoning.body` slot 的 priority 50 occupant 为 active。通过修改 profile 触发一次 HMR 重组合后，链接包 `host/index.js` 与 `package.json` 被重新加载。
- 说明：DSH 自动升级后用户可见 UI 仍保留旧页面状态；刷新页面/重试后由 DSH 0.3 的 WebServer 验证新认证路径。

## [0.2.1] — 2026-12-20

修复“长思考翻译到一半就整段回退原文”的失败处理，并改善慢速本地模型下的请求排队。

### Fixed

- **Client：局部失败不再中止整段翻译**。单个分片失败时只保留该分片原文，已译分片与后续分片继续保留/翻译；不再因为一次失败把整段已译内容切回完整原文。新完成的流式分片仍会继续翻译。
- **Client：失败状态可恢复**。失败分片被新文本替换、或 `retry()` 后成功时，失败标记自动清除；`retry()` 仍只重试尚未成功翻译的分片。
- **Client：全页翻译队列**。同一页面的多个展开思考正文不再同时挤向单槽的本地 Ollama；请求逐个发送，避免因排队等待而超过 Host 单路由/总预算，失败请求也不阻塞后续请求。
- **失败文案**：改为“有片段未能翻译，已保留原文”/“Some fragments could not be translated; originals kept.”，与实际展示一致。

### Changed

- **Client 单请求超时 70 s → 90 s**。配合 profile 中可调大的总预算（例如本机把 9B 路由设为 45 s、总预算 60 s），同时满足 `totalTimeoutMs + 8 s（联网检索最坏）+ 余量 < 90 s`。
- README / README-host / README-client 更新失败/重试、并发队列、超时与测试数量的说明。

### Added (docs)

- README 增加“将某个模型固定到指定显卡（可选，多 Ollama 实例）”通用说明；无代码默认值变化。

### Verification

- `node host/selftest.mjs` 27/27；`host/settings.test.mjs` 9/9；`host/retrieval.test.mjs` 43/43；`client/test/client-core.test.cjs` 64/64（新增排队测试，更新失败/视图/集成测试）；`client/test/live-settings-smoke.mjs` 7/7。
- 本机 6700 XT 上的 `index-translate:9b` 真实 Host 请求：1523 UTF-16 字符分片约 19.6 s，成功返回 `provider=ollama, model=index-translate:9b`；短片段约 1–6 s。
- 本机专用 Ollama 服务已改为可自恢复的监督方式（开机/更新后重新启动，并在确认 RX 6700 XT 被 Vulkan 发现后才接受并预热模型），相关脚本与验证记录属于本机部署，不在仓库内。

## [0.2.0] — 2026-12-18

首个带设置页的版本。默认仍是“仅本机小模型”；DSH 在线模型与联网辅助检索均为显式可选能力。

### Added

- **插件设置页**：注册 `plugins.bundle.config`（key `dsh-cn-reason-local`），菜单位置为 **Plugins（插件）→ 中文思考 · 本地小模型 → 思考过程翻译设置**。可添加/移除/上移/下移本地模型（LM Studio/Ollama 自动发现）与 DSH 提供方模型，切换全局 `webAssist`，保存/重新载入，并在 `web` / `llm` / `configEditor` 能力缺失时显示警告。
- **Host 设置 API**：`GET/POST /cn-reason-local/settings`。GET 返回当前 `config`、`available.local`、`available.dsh` 与 `capabilities`；POST 仅接受 `{routes, webAssist}`，经 DSH `configEditor` 写回 profile 的 `cordis.patch.yml`；GET 不返回 `apiKey`，保存时保留未改动本地路由的原 `apiKey`。保存触发 Host HMR 时，Client 通过延迟重新 GET 并比对确认是否生效。
- **DSH 提供方路由（`kind: "dsh"`）**：通过 DSH `ctx.llm` 调用用户已配置的模型（通常为在线 API），凭据完全由 DSH 管理。支持最低 reasoning effort 选择（`off`/`none`/首个）、系统提示词、内联 `<think>...</think>` 剥离、`max-tokens`/`length` 截断判定；默认单路由超时 30 s。`available.dsh` 会过滤 `ollama`、`lmstudio` 这两个本地 provider id。
- **联网辅助检索（`webAssist`，默认关闭）**：新增纯模块 `host/retrieval.js`（`extractSearchQueries`、`buildRetrievalContext`），从思考原文提取 0–2 条短查询（每条 ≤200 字符），通过 DSH `ctx.web.search` 搜索，并把结果作为带“不可信外部参考资料”标记的提示块（默认 ≤3000 字符）附加到系统提示词；搜索失败/无结果/无提供方时退化为直接翻译。
- **会话绑定的搜索发起上下文**：`POST /cn-reason-local/translate` 新增可选 `sessionId`；Client 从思考正文 slot 注入当前会话 id 并随请求发送。Host 用它通过 `ctx.agents.get(sessionId)` + `agents.withInitiator` 在 live 会话 agent 上下文中执行搜索，供需要账号登录的搜索提供方（如 `deepseek-search-api`）解析身份；无 live agent 时仍可直接搜索（适用于 API Key 型搜索提供方）。
- **翻译响应扩展**：成功响应新增 `webAssist: {requested, used}`；空文本响应保持原样。
- **测试**：新增 `host/settings.test.mjs`（9 项）、`host/retrieval.test.mjs`（43 项）、`client/test/live-settings-smoke.mjs`（7 项）；`client/test/client-core.test.cjs` 扩至 63 项；`host/selftest.mjs` 保持 27 项；`client/test/live-host-smoke.mjs` 保留为可选的本地链路冒烟。
- **发布文件**：`SECURITY.md`、`CHANGELOG.md`、`.gitignore`、`.github/workflows/ci.yml`（Node 24）；三份 README、`locale/*.json` 与 `cordis.patch.yml` 注释同步更新。

### Changed

- **Client 单请求超时 50 s → 70 s**（0.2.0）。Host 默认 `totalTimeoutMs` 仍为 40 s，联网检索阶段另有最多 8 s，DSH 路由默认 30 s；70 s 仅作客户端兜底。`totalTimeoutMs` 可通过 profile 配置调整，但应保留余量（`totalTimeoutMs + 8 s < 70 s`）。
- 设置页只编辑路由列表顺序与 `webAssist`；`totalTimeoutMs`、单路由 `timeoutMs`/`maxTokens`/`temperature`/`numCtx`、`probe`、`systemPrompt` 仍在 profile patch 中配置（已存在路由的可选字段在设置页保存时保留）。目标语种仍固定为简体中文，没有语种选择 UI。
- 文档明确区分“默认仅本机”与“用户显式配置在线路由/开启联网检索后才出网”，移除了“任何情况下都不调用外部服务”的旧表述。

### Verification & known limitations

- 自动化：`node host/selftest.mjs` 27/27；`host/settings.test.mjs` 9/9；`host/retrieval.test.mjs` 43/43；`client/test/client-core.test.cjs` 63/63；`node client/test/live-settings-smoke.mjs` 7/7；`node client/test/live-host-smoke.mjs` 通过（本机 Ollama 可用时）。
- 隔离 DSH Web 测试 profile 中，设置页渲染、添加 `ollama/index-translate:9b`、将其移到 DSH 路由之上、开启 `webAssist`、保存并持久化均已验证；保存提示“设置已保存”，Host GET 确认新配置，随后翻译走 `ollama/index-translate:9b`。
- DSH 提供方路由通过指向本机 OpenAI 兼容 mock 的测试 provider 验证；**真实外部在线 provider 未被调用**。
- 测试 profile 缺少 `DEEPSEEK_API_KEY`，**实际 DSH 联网搜索未被触发**；查询提取、上下文注入、搜索失败回退与 `agents.withInitiator` 上下文由单元测试覆盖。真实账号型搜索仍需在已配置搜索提供方的 live 会话中验证。
- DSH provider 对 system/developer role 的兼容性因 provider 而异；只在 pi-ai 的 OpenAI 兼容 mock 上观察到系统提示以 `developer` role 发送，真实外部 provider 未逐一验证。
- 真实 Desktop `dsh-app://app` 窗口内的翻译/设置操作未直接验证；Web 测试 profile 与单测覆盖了主要链路。
- 安装方式实测了本地 `link:`；Git 源安装由 DSH 插件页/pnpm 流程负责，未在本次发布准备中单独验证。
- 界面中的翻译中/失败/模型提示文案已改为中性措辞（“正在翻译思考内容”“翻译失败，已显示原文”“翻译模型”），不再把 DSH 在线路由误写为“本地”；实际 provider/model 仍显示在提示与诊断属性中。
- `qwen3.8:27b` 仍不在默认链，未在默认链中做真实调用验证（冷加载约 44 s）。

## [0.1.0] — 2026-12-18（初始内部版本，未公开发布）

- 仅本机翻译链：LM Studio `gemma-4-12b-it-qat` → Ollama `qwen3.5:0.8b`，loopback-only + 短探测/缓存 + 40 s 总预算。
- 同源 `POST /cn-reason-local/translate`（DSH 认证栅栏 + Host/Origin 校验），Client `conversation.chat.reasoning.body` slot 替换 + 官方 Markdown Factory + 查看原文/重试。
- 无设置页、无 DSH 在线路由、无联网检索；目标语言固定 `zh-CN`。
- `package.json` 版本 0.1.0，`private: true`。
