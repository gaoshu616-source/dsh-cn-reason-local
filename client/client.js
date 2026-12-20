/*
 * dsh-cn-reason-local — browser (client) half.
 *
 * What this module does
 * ---------------------
 * While a reasoning block is expanded, the official Chat renders the
 * `conversation.chat.reasoning.body` single slot. This module registers a
 * replacement entry (lower priority than the shipped 100) that:
 *   1. Keeps the Session text untouched: it only prepares a display string.
 *   2. Translates only fragments whose prose is predominantly non-Chinese.
 *   3. Calls the same-origin Host route `POST /cn-reason-local/translate`.
 *      The Host owns route selection and fallback. The built-in default chain
 *      holds only the small local models: LM Studio gemma-4-12b-it-qat →
 *      Ollama qwen3.5:0.8b; qwen3.8:27b is opt-in only. Users may configure
 *      additional local routes, DSH online routes and web-assisted retrieval
 *      on the settings page; this module never talks to a model or any external
 *      service directly and never sends an auth header.
 *   4. Reuses the official `conversation.chat.reasoning.content` Factory for
 *      Markdown rendering (including code blocks and footnotes).
 *   5. Keeps a "View original / View translation" toggle, leaves untranslated
 *      fragments in their original language, keeps translating later fragments
 *      after a single failure, and offers a manual retry for failed fragments.
 *   6. Also registers the bundle settings page (`plugins.bundle.config`, key
 *      `dsh-cn-reason-local`) so the ordered route list and the global
 *      `webAssist` toggle can be edited through the same-origin
 *      `GET/POST /cn-reason-local/settings` routes. The page keeps only
 *      Simplified Chinese (`zh-CN`) as the target language and never displays
 *      or sends API keys.
 *
 * Browser module contract
 * -----------------------
 *   window.__ModuleLoader__.load({ id: "dsh-cn-reason-local",
 *     factory(require) { ... return { inject, apply } } })
 * The factory is side-effect free: it only reads `react` and defines values.
 * Locale dictionaries, the <style> tag and the slot entry are all installed
 * from `apply(ctx)` through `ctx.effect` / `ctx.slots.inject`, so unload and
 * HMR clean them up. No relative imports, no build step.
 *
 * Attribution
 * -----------
 * `reasoningFragments` and the lifecycle shape of `ReasoningTranslation`
 * are adapted from the MIT-licensed package
 * `@deepseek-ai/dsh-experimental-client-ui-cot-translation`
 * (lib/client.js, `reasoningFragments` / `ReasoningTranslation`, and the
 * "single slot + Content Factory + view toggle + retry" presentation).
 * The language filter, the Host-route transport, the validation and the
 * tests are specific to this plugin.
 */

window.__ModuleLoader__.load({
  id: "dsh-cn-reason-local",
  factory: (require) => {
    "use strict";

    const React = require("react");

    /* =====================================================================
     * 可调配置（全部集中在这里；改这里即可，无需改其它代码）
     * ===================================================================== */

    /** 浏览器模块 id，与 package.json 的 name 一致。 */
    const PACKAGE_ID = "dsh-cn-reason-local";

    /** 被替换的 slot：官方 DefaultReasoningBody 以 priority 100 注册。 */
    const SLOT_NAME = "conversation.chat.reasoning.body";

    /** 官方 Markdown Factory：本插件只负责把显示文本传进去。 */
    const CONTENT_FACTORY = "conversation.chat.reasoning.content";

    /**
     * 替换优先级。single slot 语义：数值更小者替换官方条目。
     * 官方 = 100；这里取 50，确保小于 100。若安装器要统一调整，只改这里。
     */
    const SLOT_PRIORITY = 50;

    /** 本插件自己的 locale 命名空间（ctx.locale.register + slot locale）。 */
    const LOCALE_NS = "dshCnReasonLocal";

    /**
     * 同源 Host 路由（相对路径，不写 host/port）。
     * 页面实际在 dsh-app://app 下加载，相对路径由桌面协议转发到 Host，
     * 同源 fetch 会自动携带浏览器/桌面会话 cookie；不要加鉴权头。
     */
    const TRANSLATE_ENDPOINT = "/cn-reason-local/translate";

    /** 设置页加载/保存用的同源 Host 路由。 */
    const SETTINGS_ENDPOINT = "/cn-reason-local/settings";

    /** 插件管理页中本组合包设置页的 slot 与 key。 */
    const SETTINGS_PAGE_SLOT = "plugins.bundle.config";
    const SETTINGS_PAGE_KEY = PACKAGE_ID;

    /** 目标语言：目前 Host 只翻译为简体中文。 */
    const TARGET_LANGUAGE = "zh-CN";

    /**
     * 单个分片的客户端安全超时（毫秒）。启用联网辅助检索或 DSH 在线路由后，
     * 一次翻译可能要等检索 + 在线/本地模型，明显慢于纯本机路径；这里取 90s
     * 作为兜底，避免 Host 异常时请求永远挂起。Host 侧应有更短的
     * totalTimeoutMs；模型级/链路级超时由 Host 负责。profile 若把总预算调到
     * 60s（如 6700 XT 上的 9B 路由），仍需为联网检索和往返留出余量。
     */
    const CLIENT_REQUEST_TIMEOUT_MS = 90000;

    /** 设置页 GET/POST 的客户端超时（毫秒）；保存本身不应长时间等待。 */
    const SETTINGS_REQUEST_TIMEOUT_MS = 15000;

    /** 保存失败后重新 GET 校验是否已生效的单次超时（毫秒）。 */
    const SETTINGS_VERIFY_TIMEOUT_MS = 5000;

    /**
     * 保存后/保存失败后重新 GET 的延迟序列（毫秒）。第一次立即读取；Host
     * 保存后可能热重载并短暂断开连接或尚未完成重载，所以再做几次短延迟重试。
     * 全部为 0 也合法（便于测试）。
     */
    const SETTINGS_VERIFY_DELAYS_MS = Object.freeze([0, 300, 900, 1800]);

    /** 路由类型：本机模型 / DSH 在线模型。 */
    const ROUTE_KIND_LOCAL = "local";
    const ROUTE_KIND_DSH = "dsh";

    /**
     * 允许在草稿与 POST 之间回传的字段（顺序固定，便于比较）。
     * 永远不包含 apiKey；endpoint/probeURL 等派生字段也不回传。
     * 新增路由只用最小字段；从 GET 读到的既有路由保留这些可选字段。
     */
    const LOCAL_ROUTE_FIELDS = Object.freeze([
      "kind",
      "provider",
      "api",
      "baseURL",
      "model",
      "reasoningEffort",
      "timeoutMs",
      "maxTokens",
      "temperature",
      "numCtx",
    ]);
    const DSH_ROUTE_FIELDS = Object.freeze([
      "kind",
      "provider",
      "model",
      "reasoningEffort",
      "timeoutMs",
      "maxTokens",
      "temperature",
    ]);
    const LOCAL_REQUIRED_FIELDS = Object.freeze(["provider", "api", "baseURL", "model"]);
    const DSH_REQUIRED_FIELDS = Object.freeze(["provider", "model"]);

    /** 能力缺失时的提示文案键。 */
    const CAPABILITY_WARNING_KEYS = Object.freeze({
      web: "capabilityWeb",
      llm: "capabilityLlm",
      configEditor: "capabilityConfigEditor",
    });

    const EMPTY_AVAILABLE = Object.freeze({ local: Object.freeze([]), dsh: Object.freeze([]) });
    const EMPTY_CAPABILITIES = Object.freeze({ web: false, llm: false, configEditor: false });

    /**
     * 每个请求发送的最大 UTF-16 code units。Host 上限约 12000，
     * 官方翻译插件按请求长度分片；这里取 1500，兼顾小模型速度与
     * 单段失败的影响面。长段落会被切成多个分片，未完成的尾部保留原文。
     */
    const MAX_TEXT_CHARS = 1500;

    /**
     * 判定“主要为非中文”的最少外文单位数（拉丁/其它文字按词计，
     * 假名/谚文按字符计）。1 个词（如 “OK”）或纯符号不翻译。
     */
    const MIN_FOREIGN_UNITS = 2;

    const STYLE_ID = PACKAGE_ID + "/styles";

    /* =====================================================================
     * Locale 文案：中文（默认回退）与英文。
     * 键名固定；`t` 不可用或返回键名时使用中文回退。
     * ===================================================================== */

    const TEXT_EN = {
      original: "View original",
      translation: "View translation",
      retry: "Retry",
      failed: "Some fragments could not be translated; originals kept.",
      translating: "Translating reasoning",
      localProvider: "Model",
      copy: "Copy",
      copied: "Copied",
      codeTitle: "Code block",
      wrap: "Wrap lines",
      unwrap: "Unwrap lines",
      footnotes: "Footnotes",
      settingsTitle: "Reasoning translation settings",
      settingsIntro:
        "Choose which local and DSH online models translate expanded reasoning into Simplified Chinese, in order. Session text and model input never change.",
      routesTitle: "Model routes (tried in order)",
      routesHint:
        "Routes are tried from top to bottom; the first one that returns a usable translation wins. Failed routes fall through to the next.",
      routesEmpty: "No routes configured. Add at least one route before saving.",
      badgeLocal: "Local",
      badgeDsh: "DSH online",
      moveUp: "Move up",
      moveDown: "Move down",
      remove: "Remove",
      add: "Add",
      addLocalTitle: "Add a local model",
      addLocalHint: "Local models offered by the Host (LM Studio / Ollama).",
      addLocalEmpty: "No local models are available. Start LM Studio or Ollama, then reload.",
      allLocalAdded: "All available local models are already in the route list.",
      addDshTitle: "Add a DSH online model",
      dshNote:
        "DSH online models and API keys are configured in DSH's model settings and credentials. This plugin stores no API keys. Note: DSH online routes send the reasoning text to the selected provider for translation; choose only providers you trust.",
      addDshEmpty:
        "No DSH online models are available. Configure a provider in DSH's model settings, then reload.",
      allDshAdded: "All available DSH online models are already in the route list.",
      dshProviderLabel: "Provider",
      dshModelLabel: "Model",
      webAssistTitle: "Web-assisted retrieval",
      webAssistLabel: "Enable web-assisted retrieval",
      webAssistPrivacy:
        "Privacy: when enabled, short search queries derived from the reasoning text are sent to the configured web search provider (DSH web search). Only those search queries are sent, not the full reasoning text. Translation still runs through the routes above.",
      capabilityWeb:
        "DSH web search is unavailable in this session. Web-assisted retrieval cannot be enabled and will not take effect.",
      capabilityLlm:
        "DSH LLM access is unavailable in this session. DSH online routes cannot be added and would not work.",
      capabilityConfigEditor:
        "DSH's config editor is unavailable, so this page cannot save settings here. Edit this plugin's config in the profile's cordis.patch.yml instead.",
      save: "Save",
      saving: "Saving…",
      reload: "Reload",
      loading: "Loading settings…",
      unsavedChanges: "Unsaved changes",
      saved: "Settings saved.",
      savedAfterRecovery:
        "Settings saved. The Host reloaded and dropped the response, and the new settings were verified.",
      loadFailed: "Could not load settings",
      saveFailed: "Could not save settings",
      validationInvalidRoute: "A route is incomplete or invalid. Remove it and add it again.",
      validationDuplicateRoute: "The route list contains duplicate entries. Remove the duplicates first.",
      validationEmptyRoutes: "At least one translation route is required.",
      validationInvalidWebAssist: "The web-assisted retrieval setting is invalid.",
      timeoutLabel: "Host total timeout",
      timeoutHint: "Total time budget for one translation across all routes, configured on the Host.",
    };

    const TEXT_ZH = {
      original: "查看原文",
      translation: "查看译文",
      retry: "重试",
      failed: "有片段未能翻译，已保留原文",
      translating: "正在翻译思考内容",
      localProvider: "翻译模型",
      copy: "复制",
      copied: "已复制",
      codeTitle: "代码块",
      wrap: "自动换行",
      unwrap: "不换行",
      footnotes: "脚注",
      settingsTitle: "思考过程翻译设置",
      settingsIntro:
        "选择把展开的思考内容翻译成简体中文时使用的本地 / DSH 在线模型及其顺序；不会改写 Session 原文或模型输入。",
      routesTitle: "翻译路由（按顺序尝试）",
      routesHint: "按从上到下的顺序尝试，第一个返回可用译文的模型生效；失败时自动尝试下一条。",
      routesEmpty: "尚未配置翻译路由；保存前至少需要添加一条路由。",
      badgeLocal: "本地",
      badgeDsh: "DSH 在线",
      moveUp: "上移",
      moveDown: "下移",
      remove: "移除",
      add: "添加",
      addLocalTitle: "添加本地模型",
      addLocalHint: "Host 提供的本地模型（LM Studio / Ollama）。",
      addLocalEmpty: "当前没有可用的本地模型。请启动 LM Studio 或 Ollama 后重新载入。",
      allLocalAdded: "所有可用的本地模型都已在路由列表中。",
      addDshTitle: "添加 DSH 在线模型",
      dshNote: "DSH 在线模型与 API Key 在 DSH 的模型设置/凭据中配置；本插件不保存任何 API Key。注意：DSH 在线路由会把待翻译的思考原文发送给对应提供方，请只选择你信任的提供方。",
      addDshEmpty: "当前没有可用的 DSH 在线模型。请先在 DSH 的模型设置中配置提供方，然后重新载入。",
      allDshAdded: "所有可用的 DSH 在线模型都已在路由列表中。",
      dshProviderLabel: "提供方",
      dshModelLabel: "模型",
      webAssistTitle: "联网辅助检索",
      webAssistLabel: "启用联网辅助检索",
      webAssistPrivacy:
        "隐私提示：开启后，从思考文本中提取的简短搜索查询会发送给已配置的网页搜索提供方（DSH 联网搜索）；只发送这些搜索查询，不发送完整思考原文。翻译仍通过上面的路由完成。",
      capabilityWeb: "当前会话未提供 DSH 网页搜索能力，联网辅助检索无法启用或不会生效。",
      capabilityLlm:
        "当前会话未提供 DSH 在线模型（LLM）能力，无法添加 DSH 在线路由，已有在线路由也不会生效。",
      capabilityConfigEditor:
        "当前会话未提供配置编辑能力，无法在此保存设置。请改为在 profile 的 cordis.patch.yml 中修改本插件配置。",
      save: "保存",
      saving: "保存中…",
      reload: "重新载入",
      loading: "正在载入设置…",
      unsavedChanges: "有未保存的更改",
      saved: "设置已保存。",
      savedAfterRecovery: "设置已保存。Host 热重载中断了响应，已重新读取并确认新设置生效。",
      loadFailed: "载入设置失败",
      saveFailed: "保存设置失败",
      validationInvalidRoute: "存在不完整或无效的路由，请移除后重新添加。",
      validationDuplicateRoute: "路由列表中存在重复项，请先移除重复项。",
      validationEmptyRoutes: "至少需要保留一条翻译路由。",
      validationInvalidWebAssist: "联网辅助检索设置无效。",
      timeoutLabel: "Host 总超时预算",
      timeoutHint: "Host 上一次翻译跨所有路由的总时间预算。",
    };

    /* =====================================================================
     * 语言判定
     * ===================================================================== */

    const RE_HAN = /\p{Script=Han}/u;
    const RE_KANA = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
    const RE_HANGUL = /\p{Script=Hangul}/u;
    const RE_LATIN = /\p{Script=Latin}/u;
    const RE_LETTER = /\p{L}/u;

    /**
     * 去掉代码、URL、HTML 和数学公式，只留下自然语言散文。
     * 代码/标识符不应左右“这是不是中文思考”的判断。
     * @param {unknown} text
     * @returns {string}
     */
    function stripCodeAndUrls(text) {
      return String(text ?? "")
        // fenced code blocks (also unterminated while streaming)
        .replace(/```[\s\S]*?(?:```|$)/g, " ")
        .replace(/~~~[\s\S]*?(?:~~~|$)/g, " ")
        // display / inline math
        .replace(/\$\$[\s\S]*?\$\$/g, " ")
        .replace(/\\\[[\s\S]*?\\\]/g, " ")
        .replace(/\\\([\s\S]*?\\\)/g, " ")
        .replace(/\$[^$\n]*\$/g, " ")
        // inline code
        .replace(/`[^`\n]*`/g, " ")
        // images and links (keep link text)
        .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
        .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
        // bare URLs and HTML-ish tags
        .replace(/https?:\/\/[^\s)>\]]+/g, " ")
        .replace(/<[^>]+>/g, " ");
    }

    /**
     * 统计散文中的语言单位：
     * - Han 字符逐字计数；
     * - 假名、谚文逐字符计数；
     * - 拉丁词与其它文字（西里尔、希腊、阿拉伯等）按连续词计数。
     * @param {unknown} text
     * @returns {{han:number,kana:number,hangul:number,latinWords:number,otherWords:number}}
     */
    function analyzeLanguage(text) {
      const prose = stripCodeAndUrls(text);
      let han = 0;
      let kana = 0;
      let hangul = 0;
      let latinWords = 0;
      let otherWords = 0;
      let inLatin = false;
      let inOther = false;
      for (const ch of prose) {
        if (RE_HAN.test(ch)) {
          han += 1;
          inLatin = false;
          inOther = false;
        } else if (RE_KANA.test(ch)) {
          kana += 1;
          inLatin = false;
          inOther = false;
        } else if (RE_HANGUL.test(ch)) {
          hangul += 1;
          inLatin = false;
          inOther = false;
        } else if (RE_LATIN.test(ch)) {
          if (!inLatin) {
            latinWords += 1;
            inLatin = true;
          }
          inOther = false;
        } else if (RE_LETTER.test(ch)) {
          if (!inOther) {
            otherWords += 1;
            inOther = true;
          }
          inLatin = false;
        } else {
          inLatin = false;
          inOther = false;
        }
      }
      return { han, kana, hangul, latinWords, otherWords };
    }

    /**
     * 判断一段文本是否“主要为非中文”。只有当非中文语言单位严格多于
     * 汉字单位、且至少达到 MIN_FOREIGN_UNITS 时才返回 true。
     * 中文里夹少量英文/代码标识符、引用一句日文/韩文，都不会触发翻译。
     * @param {unknown} text
     * @returns {boolean}
     */
    function isMostlyNonChinese(text) {
      const stats = analyzeLanguage(text);
      const foreign = stats.latinWords + stats.otherWords + stats.kana + stats.hangul;
      if (foreign < MIN_FOREIGN_UNITS) return false;
      return foreign > stats.han;
    }

    /**
     * @param {unknown} text
     * @returns {number} 文中 Han 字符数（不剥离代码；用于结果校验）。
     */
    function countHan(text) {
      let count = 0;
      for (const ch of String(text ?? "")) if (RE_HAN.test(ch)) count += 1;
      return count;
    }

    /* =====================================================================
     * 分片（改写自官方 MIT 代码，保留其精确空白与代理对处理）
     * ===================================================================== */

    /**
     * 把思考文本切成“已完成段落 + 未完成尾段”的分片。
     * 段落分隔符为 Markdown 空行；超过 limit 的段落再按空白切分。
     * 每个分片的 `text + suffix` 精确还原原文字符；流式时最后一段
     * `complete=false`，因此不会反复翻译不断增长的尾段。
     *
     * @param {unknown} text - 原始思考文本（保留精确空白）。
     * @param {boolean} running - 尾段是否仍在流式增长。
     * @param {number} [maxTextChars] - 单个分片的 UTF-16 上限。
     * @returns {Array<{text:string,suffix:string,complete:boolean}>}
     */
    function reasoningFragments(text, running, maxTextChars) {
      const source = String(text ?? "");
      const rawLimit = Math.floor(Number(maxTextChars));
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : MAX_TEXT_CHARS;
      const result = [];
      const separator = /\r?\n(?:[\t ]*\r?\n)+/g;
      let start = 0;
      while (true) {
        const match = separator.exec(source);
        let remaining = source.slice(start, match?.index ?? source.length);
        while (remaining.length > limit) {
          let cut = limit;
          // never split a UTF-16 surrogate pair
          if (/[\uD800-\uDBFF]/.test(remaining.charAt(cut - 1))) cut -= 1;
          if (cut <= 0) cut = Math.min(2, remaining.length);
          const whitespace = remaining.slice(0, cut).search(/\s+\S*$/);
          if (whitespace > 0) cut = whitespace;
          const chunk = remaining.slice(0, cut);
          remaining = remaining.slice(cut);
          const suffix = remaining.match(/^\s+/)?.[0] ?? "";
          remaining = remaining.slice(suffix.length);
          result.push({ text: chunk, suffix, complete: true });
        }
        result.push({
          text: remaining,
          suffix: match?.[0] ?? "",
          complete: match !== null || !running,
        });
        if (match === null) return result;
        start = match.index + match[0].length;
      }
    }

    /* =====================================================================
     * 结果清洗 / 校验
     * ===================================================================== */

    /**
     * 清洗 Host 返回（或模型返回）的译文：去掉换行归一化后的多余空白、
     * `<think>` 块、整段代码围栏、以及 “译文：” 之类的前缀。
     * 不改变正文里的 Markdown 结构。
     * @param {unknown} raw
     * @returns {string}
     */
    function normalizeTranslation(raw) {
      let text = String(raw ?? "")
        .replace(/\r\n?/g, "\n")
        .trim();
      text = text.replace(/^<think>[\s\S]*?<\/think>\s*/i, "");
      const fenced = text.match(/^```[^\n]*\n([\s\S]*?)\n```$/);
      if (fenced) text = fenced[1].trim();
      text = text.replace(
        /^(?:译文|翻译|简体中文|Translation|Simplified Chinese)\s*[:：]\s*/i,
        "",
      );
      return text.trim();
    }

    /**
     * 译文是否可用：非空、不等于原文、含汉字、且结果本身不是“非中文为主”
     * （防止模型原样回显、拒译或只做了一半）。
     * @param {string} source
     * @param {string} translation
     * @returns {boolean}
     */
    function isValidTranslation(source, translation) {
      if (typeof translation !== "string") return false;
      const out = translation.trim();
      if (out === "") return false;
      if (out === String(source ?? "").trim()) return false;
      if (countHan(out) === 0) return false;
      return !isMostlyNonChinese(out);
    }

    /* =====================================================================
     * 设置页纯逻辑：路由列表、序列化、展示标签、能力与校验
     * 这里不访问 DOM/网络/React，全部由 client-core.test.cjs 覆盖。
     * ===================================================================== */

    /** @param {unknown} value @returns {boolean} */
    function isPlainObject(value) {
      return typeof value === "object" && value !== null && !Array.isArray(value);
    }

    /** @param {unknown} value @returns {string} */
    function trimmedString(value) {
      return typeof value === "string" ? value.trim() : "";
    }

    /**
     * 路由类型。缺少 kind 的旧式本地路由按 local 处理；未知 kind 返回 null。
     * @param {unknown} route
     * @returns {"local"|"dsh"|null}
     */
    function routeKindOf(route) {
      if (!isPlainObject(route)) return null;
      if (route.kind === ROUTE_KIND_DSH) return ROUTE_KIND_DSH;
      if (route.kind === undefined || route.kind === null || route.kind === ROUTE_KIND_LOCAL) {
        return ROUTE_KIND_LOCAL;
      }
      return null;
    }

    /**
     * 规范化单条路由：只保留该类型允许的字段，顺序固定；apiKey 与派生/
     * 未知字段一律丢弃。必填字段缺失或类型不对时返回 null。
     * - local: provider/api/baseURL/model 必填，可选 reasoningEffort/timeoutMs/
     *   maxTokens/temperature/numCtx；
     * - dsh: provider/model 必填，可选 reasoningEffort/timeoutMs/maxTokens/
     *   temperature。
     * 空字符串的 reasoningEffort 会保留（它是 Host 的合法取值，缺省可能被
     * 默认成别的东西）。
     * @param {unknown} raw
     * @returns {object|null}
     */
    function normalizeRoute(raw) {
      if (!isPlainObject(raw)) return null;
      const kind = routeKindOf(raw);
      if (kind === null) return null;
      const fields = kind === ROUTE_KIND_DSH ? DSH_ROUTE_FIELDS : LOCAL_ROUTE_FIELDS;
      const required = kind === ROUTE_KIND_DSH ? DSH_REQUIRED_FIELDS : LOCAL_REQUIRED_FIELDS;
      const route = { kind };
      for (const field of fields) {
        if (field === "kind") continue;
        const value = raw[field];
        if (value === undefined || value === null) continue;
        if (field === "reasoningEffort") {
          if (typeof value === "string") route[field] = value.trim();
          continue;
        }
        if (required.includes(field)) {
          const text = typeof value === "string" ? value.trim() : "";
          if (text === "") return null;
          route[field] = text;
          continue;
        }
        // 其余可选字段只接受有限数字（timeoutMs/maxTokens/temperature/numCtx）。
        if (typeof value === "number" && Number.isFinite(value)) route[field] = value;
      }
      for (const field of required) {
        if (typeof route[field] !== "string" || route[field] === "") return null;
      }
      return route;
    }

    /**
     * 规范化 GET 返回的 config；无效路由被丢弃，webAssist 严格取布尔，
     * totalTimeoutMs 缺失时记为 null。
     * @param {unknown} rawConfig
     * @returns {{routes:Array<object>, webAssist:boolean, totalTimeoutMs:number|null}}
     */
    function normalizeSettingsConfig(rawConfig) {
      const input = isPlainObject(rawConfig) ? rawConfig : {};
      const routes = [];
      if (Array.isArray(input.routes)) {
        for (const rawRoute of input.routes) {
          const route = normalizeRoute(rawRoute);
          if (route !== null) routes.push(route);
        }
      }
      const totalTimeoutMs =
        typeof input.totalTimeoutMs === "number" && Number.isFinite(input.totalTimeoutMs)
          ? input.totalTimeoutMs
          : null;
      return {
        routes,
        webAssist: input.webAssist === true,
        totalTimeoutMs,
      };
    }

    /**
     * 由已加载配置生成可编辑草稿（只含 routes/webAssist，路由对象为新拷贝）。
     * @param {unknown} config
     * @returns {{routes:Array<object>, webAssist:boolean}}
     */
    function configToDraft(config) {
      const normalized = normalizeSettingsConfig(config);
      return {
        routes: normalized.routes.map((route) => ({ ...route })),
        webAssist: normalized.webAssist,
      };
    }

    /**
     * 规范化 available 列表：丢弃不完整条目；标签缺失时回退到 provider/id。
     * @param {unknown} rawAvailable
     * @returns {{local:Array<object>, dsh:Array<object>}}
     */
    function normalizeAvailable(rawAvailable) {
      const input = isPlainObject(rawAvailable) ? rawAvailable : {};
      const local = [];
      if (Array.isArray(input.local)) {
        for (const raw of input.local) {
          if (!isPlainObject(raw)) continue;
          const provider = trimmedString(raw.provider);
          const api = trimmedString(raw.api);
          const baseURL = trimmedString(raw.baseURL);
          const model = trimmedString(raw.model);
          if (provider === "" || api === "" || baseURL === "" || model === "") continue;
          local.push({
            provider,
            label: trimmedString(raw.label) || provider,
            api,
            baseURL,
            model,
          });
        }
      }
      const dsh = [];
      if (Array.isArray(input.dsh)) {
        for (const raw of input.dsh) {
          if (!isPlainObject(raw)) continue;
          const provider = trimmedString(raw.provider);
          if (provider === "") continue;
          const models = [];
          if (Array.isArray(raw.models)) {
            for (const rawModel of raw.models) {
              if (!isPlainObject(rawModel)) continue;
              const id = trimmedString(rawModel.id);
              if (id === "") continue;
              models.push({ id, name: trimmedString(rawModel.name) || id });
            }
          }
          dsh.push({
            provider,
            displayName: trimmedString(raw.displayName) || provider,
            models,
          });
        }
      }
      return { local, dsh };
    }

    /**
     * 规范化 capabilities；非 true 一律视为 false（失败关闭）。
     * @param {unknown} rawCapabilities
     * @returns {{web:boolean, llm:boolean, configEditor:boolean}}
     */
    function normalizeCapabilities(rawCapabilities) {
      const input = isPlainObject(rawCapabilities) ? rawCapabilities : {};
      return {
        web: input.web === true,
        llm: input.llm === true,
        configEditor: input.configEditor === true,
      };
    }

    /**
     * 按固定顺序列出缺失能力（web、llm、configEditor）。
     * @param {unknown} capabilities
     * @returns {string[]}
     */
    function capabilityWarnings(capabilities) {
      const normalized = normalizeCapabilities(capabilities);
      const warnings = [];
      if (!normalized.web) warnings.push("web");
      if (!normalized.llm) warnings.push("llm");
      if (!normalized.configEditor) warnings.push("configEditor");
      return warnings;
    }

    /** @param {string} capability @returns {string|null} */
    function capabilityWarningKey(capability) {
      return Object.prototype.hasOwnProperty.call(CAPABILITY_WARNING_KEYS, capability)
        ? CAPABILITY_WARNING_KEYS[capability]
        : null;
    }

    /**
     * Save 需要 configEditor；DSH 在线路由需要 llm；联网辅助开启需要 web。
     */
    function canSaveSettings(capabilities) {
      return normalizeCapabilities(capabilities).configEditor === true;
    }
    function canAddDshRoutes(capabilities) {
      return normalizeCapabilities(capabilities).llm === true;
    }
    function canEnableWebAssist(capabilities) {
      return normalizeCapabilities(capabilities).web === true;
    }

    /**
     * 由 available.local 条目生成“新增本地路由”：只带最小字段。
     * available 里的 label 等展示字段不会进入路由。
     * @param {unknown} entry
     * @returns {object|null}
     */
    function makeLocalRoute(entry) {
      if (!isPlainObject(entry)) return null;
      return normalizeRoute({
        kind: ROUTE_KIND_LOCAL,
        provider: trimmedString(entry.provider),
        api: trimmedString(entry.api),
        baseURL: trimmedString(entry.baseURL),
        model: trimmedString(entry.model),
      });
    }

    /**
     * 由 provider + model 生成“新增 DSH 在线路由”：只带最小字段。
     * @param {unknown} provider
     * @param {unknown} model
     * @returns {object|null}
     */
    function makeDshRoute(provider, model) {
      return normalizeRoute({
        kind: ROUTE_KIND_DSH,
        provider: trimmedString(provider),
        model: trimmedString(model),
      });
    }

    /**
     * 追加一条路由（返回新数组；不修改输入）。无效路由不追加并返回原数组。
     * @param {Array<object>} routes
     * @param {unknown} route
     * @returns {Array<object>}
     */
    function appendRoute(routes, route) {
      const list = Array.isArray(routes) ? routes : [];
      const normalized = normalizeRoute(route);
      if (normalized === null) return list;
      return list.concat([normalized]);
    }

    /**
     * 上移/下移一条路由；越界或 delta 为 0 时返回原数组（同一引用）。
     * @param {Array<object>} routes
     * @param {number} index
     * @param {number} delta -1 上移，+1 下移
     * @returns {Array<object>}
     */
    function moveRoute(routes, index, delta) {
      if (!Array.isArray(routes)) return [];
      if (!Number.isInteger(index) || !Number.isInteger(delta) || delta === 0) return routes;
      const target = index + delta;
      if (index < 0 || index >= routes.length || target < 0 || target >= routes.length) return routes;
      const next = routes.slice();
      const item = next[index];
      next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    }

    /**
     * 删除一条路由；索引无效时返回原数组。
     * @param {Array<object>} routes
     * @param {number} index
     * @returns {Array<object>}
     */
    function removeRoute(routes, index) {
      if (!Array.isArray(routes)) return [];
      if (!Number.isInteger(index) || index < 0 || index >= routes.length) return routes;
      return routes.slice(0, index).concat(routes.slice(index + 1));
    }

    /**
     * 路由身份（用于去重）：本地路由比较 provider/api/baseURL/model；DSH 比较
     * provider/model。可选参数（timeoutMs 等）不参与身份判断。
     * @param {unknown} route
     * @returns {string}
     */
    function routeIdentity(route) {
      const normalized = normalizeRoute(route);
      if (normalized === null) return "";
      if (normalized.kind === ROUTE_KIND_DSH) {
        return ["dsh", normalized.provider, normalized.model].join("\u0000");
      }
      return ["local", normalized.provider, normalized.api, normalized.baseURL, normalized.model].join("\u0000");
    }

    /**
     * @param {Array<object>} routes
     * @param {unknown} candidate
     * @returns {number} 已存在时返回索引，否则 -1
     */
    function findRouteIndex(routes, candidate) {
      const identity = routeIdentity(candidate);
      if (identity === "" || !Array.isArray(routes)) return -1;
      return routes.findIndex((route) => routeIdentity(route) === identity);
    }

    /**
     * 规范化路由列表（丢弃无效项，保留顺序）。用于 POST 与比较。
     * @param {unknown} routes
     * @returns {Array<object>}
     */
    function serializeRoutes(routes) {
      if (!Array.isArray(routes)) return [];
      const out = [];
      for (const rawRoute of routes) {
        const route = normalizeRoute(rawRoute);
        if (route !== null) out.push(route);
      }
      return out;
    }

    /**
     * POST body / 比较用负载：严格只含 routes 与 webAssist。
     * 不含顶层未知字段，也不含 apiKey。
     * @param {unknown} settings
     * @returns {{routes:Array<object>, webAssist:boolean}}
     */
    function serializeSettingsPayload(settings) {
      const input = isPlainObject(settings) ? settings : {};
      return {
        routes: serializeRoutes(input.routes),
        webAssist: input.webAssist === true,
      };
    }

    /**
     * 用于“是否有未保存修改”的精确比较：路由顺序、可选字段、webAssist 全部
     * 比较；apiKey/派生字段被忽略；totalTimeoutMs 不参与。
     * @param {unknown} a
     * @param {unknown} b
     * @returns {boolean}
     */
    function settingsEqual(a, b) {
      const left = serializeSettingsPayload(a);
      const right = serializeSettingsPayload(b);
      return (
        JSON.stringify({ routes: left.routes, webAssist: left.webAssist }) ===
        JSON.stringify({ routes: right.routes, webAssist: right.webAssist })
      );
    }

    /**
     * 保存后确认用：desired 中出现的每个字段都必须与 actual 一致；actual 额外
     * 拥有服务端补全的可选字段（例如新增路由的默认 timeoutMs）不算不一致；
     * 路由数量、顺序、kind 与 webAssist 必须一致。apiKey 不参与。
     * @param {unknown} desired
     * @param {unknown} actual
     * @returns {boolean}
     */
    function settingsApplied(desired, actual) {
      if (!isPlainObject(desired) || !isPlainObject(actual)) return false;
      const wanted = serializeSettingsPayload(desired);
      const got = serializeSettingsPayload(actual);
      if (wanted.webAssist !== got.webAssist) return false;
      if (wanted.routes.length !== got.routes.length) return false;
      for (let index = 0; index < wanted.routes.length; index += 1) {
        const target = wanted.routes[index];
        const source = got.routes[index];
        if (target.kind !== source.kind) return false;
        for (const key of Object.keys(target)) {
          if (!Object.prototype.hasOwnProperty.call(source, key)) return false;
          if (source[key] !== target[key]) return false;
        }
      }
      return true;
    }

    /**
     * 保存前校验草稿：路由必须完整、无重复；webAssist 必须为布尔。
     * 空路由列表合法（页面只提示风险，不阻止保存）。
     * @param {unknown} draft
     * @returns {{ok:boolean, errors:Array<{code:string, index?:number}>}}
     */
    function validateSettingsDraft(draft) {
      const errors = [];
      if (!isPlainObject(draft)) {
        return { ok: false, errors: [{ code: "INVALID_ROUTES" }] };
      }
      if (draft.webAssist !== true && draft.webAssist !== false) {
        errors.push({ code: "INVALID_WEB_ASSIST" });
      }
      if (!Array.isArray(draft.routes)) {
        errors.push({ code: "INVALID_ROUTES" });
        return { ok: false, errors };
      }
      // The Host's settings API requires at least one route, so catch it here
      // with a clear message instead of letting POST return a generic 400.
      if (draft.routes.length === 0) {
        errors.push({ code: "EMPTY_ROUTES" });
      }
      const seen = new Set();
      for (let index = 0; index < draft.routes.length; index += 1) {
        const route = normalizeRoute(draft.routes[index]);
        if (route === null) {
          errors.push({ code: "INVALID_ROUTE", index });
          continue;
        }
        const identity = routeIdentity(route);
        if (seen.has(identity)) {
          errors.push({ code: "DUPLICATE_ROUTE", index });
        } else {
          seen.add(identity);
        }
      }
      return { ok: errors.length === 0, errors };
    }

    /**
     * 路由展示主标签：能在 available 中找到精确的 provider+model 时使用其
     * label/displayName/name，否则按 “provider / model” 原文回退（仍可显示，
     * 即使该模型当前不可用）。
     * @param {unknown} route
     * @param {unknown} available
     * @returns {string}
     */
    function routeDisplayLabel(route, available) {
      const normalized = normalizeRoute(route);
      if (normalized === null) return "";
      const catalog = normalizeAvailable(available);
      if (normalized.kind === ROUTE_KIND_DSH) {
        const providerEntry = catalog.dsh.find((entry) => entry.provider === normalized.provider);
        if (providerEntry !== undefined) {
          const modelEntry = providerEntry.models.find((entry) => entry.id === normalized.model);
          if (modelEntry !== undefined) {
            return providerEntry.displayName + " / " + modelEntry.name;
          }
        }
        return normalized.provider + " / " + normalized.model;
      }
      const localEntry = catalog.local.find(
        (entry) => entry.provider === normalized.provider && entry.model === normalized.model,
      );
      if (localEntry !== undefined) return localEntry.label + " / " + normalized.model;
      return normalized.provider + " / " + normalized.model;
    }

    /**
     * 路由副标签：本地路由显示 api 与 baseURL，DSH 在线路由没有副标签。
     * @param {unknown} route
     * @returns {string}
     */
    function routeDisplayMeta(route) {
      const normalized = normalizeRoute(route);
      if (normalized === null || normalized.kind !== ROUTE_KIND_LOCAL) return "";
      return [normalized.api, normalized.baseURL].filter((part) => typeof part === "string" && part !== "").join(" · ");
    }

    /**
     * 本地模型下拉选择：越界/非整数回退到第一项；无候选返回 index -1。
     * @param {unknown} localEntries
     * @param {unknown} selectedIndex
     * @returns {{index:number, entry:object|null}}
     */
    function resolveLocalSelection(localEntries, selectedIndex) {
      const list = Array.isArray(localEntries) ? localEntries : [];
      if (list.length === 0) return { index: -1, entry: null };
      const wanted = Number.isInteger(selectedIndex) ? selectedIndex : 0;
      const index = wanted >= 0 && wanted < list.length ? wanted : 0;
      return { index, entry: list[index] };
    }

    /**
     * DSH 提供方/模型下拉选择：优先保留合法选择；提供方无效或没有模型时回退
     * 到第一个有模型的提供方；模型无效时回退到该提供方的第一个模型。
     * @param {unknown} dshEntries
     * @param {unknown} selectedProvider
     * @param {unknown} selectedModel
     * @returns {{provider:string, displayName:string, models:Array<{id:string,name:string}>, model:string, modelName:string}|null}
     */
    function resolveDshSelection(dshEntries, selectedProvider, selectedModel) {
      const list = Array.isArray(dshEntries)
        ? dshEntries.filter((entry) => isPlainObject(entry) && typeof entry.provider === "string")
        : [];
      if (list.length === 0) return null;
      const modelsOf = (entry) =>
        Array.isArray(entry.models)
          ? entry.models
              .filter((model) => isPlainObject(model) && typeof model.id === "string" && model.id !== "")
              .map((model) => ({
                id: model.id,
                name: typeof model.name === "string" && model.name !== "" ? model.name : model.id,
              }))
          : [];
      let providerEntry = list.find((entry) => entry.provider === selectedProvider);
      if (providerEntry === undefined || modelsOf(providerEntry).length === 0) {
        const withModels = list.find((entry) => modelsOf(entry).length > 0);
        if (withModels !== undefined) providerEntry = withModels;
        else if (providerEntry === undefined) providerEntry = list[0];
      }
      if (providerEntry === undefined) return null;
      const models = modelsOf(providerEntry);
      const modelEntry = models.find((entry) => entry.id === selectedModel) || models[0] || null;
      return {
        provider: providerEntry.provider,
        displayName:
          typeof providerEntry.displayName === "string" && providerEntry.displayName !== ""
            ? providerEntry.displayName
            : providerEntry.provider,
        models,
        model: modelEntry === null ? "" : modelEntry.id,
        modelName: modelEntry === null ? "" : modelEntry.name,
      };
    }

    /**
     * 规范化 GET /settings 响应。
     * @param {unknown} data
     * @returns {{config:object, available:object, capabilities:object}}
     */
    function normalizeSettingsResponse(data) {
      const input = isPlainObject(data) ? data : {};
      return {
        config: normalizeSettingsConfig(input.config),
        available: normalizeAvailable(input.available),
        capabilities: normalizeCapabilities(input.capabilities),
      };
    }

    /** 安全、可显示的设置错误码（只允许短标识符，防止把任意字符串回显到 UI）。 */
    function settingsErrorCode(error) {
      if (!isPlainObject(error)) return "";
      const code = typeof error.code === "string" ? error.code : "";
      return /^[A-Za-z0-9_.-]{1,64}$/.test(code) ? code : "";
    }

    /**
     * 服务端错误附带的诊断信息（如 Host 400 的 message）。去掉控制字符、
     * 折叠空白并限制长度，避免把任意/超长字符串直接塞进 UI。
     * @param {unknown} error
     * @returns {string}
     */
    function settingsErrorDetail(error) {
      if (!isPlainObject(error)) return "";
      const detail = typeof error.detail === "string" ? error.detail : "";
      return detail
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 160);
    }

    /* =====================================================================
     * 同源 Host 路由传输
     * ===================================================================== */

    /**
     * @param {string} code
     * @param {string} message
     * @param {{status?:number, detail?:string, validation?:boolean}} [extra]
     * @returns {Error & {code:string, localTranslationAttempt:true, status?:number}}
     */
    function attemptError(code, message, extra) {
      const error = new Error(message || code);
      error.name = "LocalTranslationError";
      error.code = code;
      error.localTranslationAttempt = true;
      if (isPlainObject(extra)) {
        if (typeof extra.status === "number" && Number.isFinite(extra.status)) error.status = extra.status;
        if (typeof extra.detail === "string" && extra.detail !== "") error.detail = extra.detail;
        if (extra.validation === true) error.validation = true;
      }
      return error;
    }

    /**
     * 取得 fetch 实现：优先注入的 fetchImpl，其次全局 fetch。
     * @param {Function|undefined} fetchImpl
     * @returns {Function}
     */
    function resolveFetchImpl(fetchImpl) {
      if (typeof fetchImpl === "function") return fetchImpl;
      if (typeof globalThis !== "undefined" && typeof globalThis.fetch === "function") {
        return globalThis.fetch.bind(globalThis);
      }
      throw attemptError("network", "fetch is not available");
    }

    function throwIfAborted(signal) {
      if (signal && signal.aborted) throw attemptError("aborted", "translation aborted");
    }

    /**
     * 发起一次 JSON 请求，并同时处理：
     * - 组件卸载时的外部 signal；
     * - 客户端安全超时（创建子 AbortController，转发外部 abort）；
     * - 非 2xx、JSON 解析失败、网络错误。
     * 定时器和监听器都在 finally 中释放，不泄漏。
     *
     * 错误对象总是带 `code`；HTTP 错误还带 `status`。错误码优先取响应 JSON 的
     * `error`（字符串或 `{code}`），否则为 `http-<status>`。
     *
     * @param {string} url
     * @param {RequestInit} init
     * @param {AbortSignal|undefined} signal
     * @param {number} timeoutMs
     * @param {(input:string, init:RequestInit)=>Promise<Response>} fetchImpl
     * @param {string} [label] - 错误消息中的路由名称（默认 "translation route"）
     * @returns {Promise<any>}
     */
    async function requestJson(url, init, signal, timeoutMs, fetchImpl, label) {
      const what = typeof label === "string" && label !== "" ? label : "translation route";
      const abortedError = () => attemptError("aborted", what + " request aborted");
      const timeoutError = () => attemptError("timeout", what + " request timed out");
      throwIfAborted(signal);
      const controller = new AbortController();
      let timedOut = false;
      const onAbort = () => controller.abort();
      if (signal) signal.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, Math.max(1, Number(timeoutMs) || CLIENT_REQUEST_TIMEOUT_MS));
      try {
        const response = await fetchImpl(url, { ...init, signal: controller.signal });
        if (signal && signal.aborted) throw abortedError();
        if (timedOut) throw timeoutError();
        const raw = await response.text();
        if (signal && signal.aborted) throw abortedError();
        if (timedOut) throw timeoutError();
        let data = null;
        let parseError = null;
        if (raw) {
          try {
            data = JSON.parse(raw);
          } catch (error) {
            parseError = error;
          }
        }
        if (!response.ok) {
          let detail = "";
          let messageDetail = "";
          if (data && typeof data === "object") {
            if (typeof data.error === "string" && data.error.trim() !== "") {
              detail = data.error.trim();
            } else if (
              data.error &&
              typeof data.error === "object" &&
              typeof data.error.code === "string" &&
              data.error.code.trim() !== ""
            ) {
              detail = data.error.code.trim();
            }
            if (typeof data.message === "string" && data.message.trim() !== "") {
              messageDetail = data.message.trim();
            } else if (
              data.error &&
              typeof data.error === "object" &&
              typeof data.error.message === "string" &&
              data.error.message.trim() !== ""
            ) {
              messageDetail = data.error.message.trim();
            }
          }
          const code = detail || "http-" + response.status;
          const shown = messageDetail || detail;
          throw attemptError(
            code,
            what + " returned HTTP " + response.status + (shown ? " (" + shown + ")" : ""),
            { status: response.status, detail: shown },
          );
        }
        if (parseError) throw attemptError("parse", what + " returned invalid JSON");
        if (data === null || typeof data !== "object") {
          throw attemptError("parse", what + " returned an empty body");
        }
        return data;
      } catch (error) {
        if (signal && signal.aborted) throw abortedError();
        if (timedOut) throw timeoutError();
        if (error && error.localTranslationAttempt) throw error;
        throw attemptError("network", error && error.message ? error.message : String(error));
      } finally {
        clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
      }
    }

    /**
     * 通过同源 Host 路由翻译一段文本。
     *
     * Request:  POST /cn-reason-local/translate
     *           { text: string, targetLanguage: "zh-CN", sessionId?: string }
     * Success:  { ok: true, text, provider, model, elapsedMs }
     * Failure:  502 { ok: false, error: "TRANSLATION_FAILED" } (or 400/401/403/413/415)
     *
     * `sessionId` is optional and only lets the Host run web-assisted search
     * inside the live session's DSH agent initiator (account-backed search
     * providers need that context). It is never used for translation content.
     * 本函数一次只发一个请求，不由客户端做模型降级（降级在 Host 内完成）。
     *
     * @param {string} text
     * @param {AbortSignal|undefined} signal
     * @param {{fetchImpl?:Function, endpoint?:string, targetLanguage?:string, timeoutMs?:number, sessionId?:string}} [options]
     * @returns {Promise<{text:string, provider:string|null, model:string|null, elapsedMs:number|null}>}
     */
    async function translateViaHost(text, signal, options) {
      const opts = options || {};
      let fetchImpl = opts.fetchImpl;
      if (!fetchImpl) {
        if (typeof globalThis !== "undefined" && typeof globalThis.fetch === "function") {
          fetchImpl = globalThis.fetch.bind(globalThis);
        } else {
          throw attemptError("network", "fetch is not available");
        }
      }
      const endpoint = opts.endpoint || TRANSLATE_ENDPOINT;
      const targetLanguage = opts.targetLanguage || TARGET_LANGUAGE;
      const timeoutMs = opts.timeoutMs == null ? CLIENT_REQUEST_TIMEOUT_MS : opts.timeoutMs;
      const sessionId =
        typeof opts.sessionId === "string" && opts.sessionId.trim() !== "" ? opts.sessionId.trim() : undefined;
      const data = await requestJson(
        endpoint,
        {
          method: "POST",
          // 同源请求自动携带 cookie；Host 路由用它做浏览器认证。
          // 不添加任何自定义鉴权头。
          credentials: "same-origin",
          // 同源相对路径 + 不跟随重定向：避免任何内容被重定向到其它源。
          cache: "no-store",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ text, targetLanguage, ...(sessionId === undefined ? {} : { sessionId }) }),
        },
        signal,
        timeoutMs,
        fetchImpl,
      );
      if (data.ok !== true) {
        const code = typeof data.error === "string" && data.error !== "" ? data.error : "TRANSLATION_FAILED";
        throw attemptError(code, "translation route reported failure: " + code);
      }
      const rawText = typeof data.text === "string" ? data.text : "";
      const translated = normalizeTranslation(rawText);
      if (!isValidTranslation(text, translated)) {
        throw attemptError("invalid-output", "translation route returned an unusable result");
      }
      return {
        text: translated,
        provider: typeof data.provider === "string" && data.provider !== "" ? data.provider : null,
        model: typeof data.model === "string" && data.model !== "" ? data.model : null,
        elapsedMs:
          typeof data.elapsedMs === "number" && Number.isFinite(data.elapsedMs) ? data.elapsedMs : null,
      };
    }

    // The dedicated Ollama server has one generation slot. When several
    // reasoning bodies are expanded, firing all their fragments at once only
    // queues them inside Ollama, where each Host request's timeout is already
    // running. Serialize translation requests per page so each request gets a
    // clean timeout budget. A failed request never blocks the next one.
    let translationTail = Promise.resolve();
    function enqueueTranslation(task) {
      const result = translationTail.then(task, task);
      translationTail = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    }

    /* =====================================================================
     * 设置页同源传输与“保存是否生效”校验
     * ===================================================================== */

    /**
     * 读取设置：GET /cn-reason-local/settings
     * 成功（200, ok:true）返回规范化后的 {config, available, capabilities}；
     * 失败抛出带 code/status 的错误。
     * @param {{fetchImpl?:Function, endpoint?:string, signal?:AbortSignal, timeoutMs?:number}} [options]
     * @returns {Promise<{config:object, available:object, capabilities:object}>}
     */
    async function fetchSettings(options) {
      const opts = options || {};
      const fetchImpl = resolveFetchImpl(opts.fetchImpl);
      const endpoint = opts.endpoint || SETTINGS_ENDPOINT;
      const timeoutMs = opts.timeoutMs == null ? SETTINGS_REQUEST_TIMEOUT_MS : opts.timeoutMs;
      const data = await requestJson(
        endpoint,
        {
          method: "GET",
          // 同源请求自动携带 cookie；不添加任何自定义鉴权头。
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
        },
        opts.signal,
        timeoutMs,
        fetchImpl,
        "settings route",
      );
      if (data.ok !== true) {
        const code = typeof data.error === "string" && data.error !== "" ? data.error : "SETTINGS_UNAVAILABLE";
        throw attemptError(code, "settings route reported failure: " + code, { detail: code });
      }
      return normalizeSettingsResponse(data);
    }

    /**
     * 保存设置：POST /cn-reason-local/settings，body 严格为 {routes, webAssist}。
     * 成功（200, ok:true）返回响应；失败抛出带 code/status 的错误。
     * @param {{routes:Array<object>, webAssist:boolean}} payload
     * @param {{fetchImpl?:Function, endpoint?:string, signal?:AbortSignal, timeoutMs?:number}} [options]
     * @returns {Promise<object>}
     */
    async function postSettings(payload, options) {
      const opts = options || {};
      const fetchImpl = resolveFetchImpl(opts.fetchImpl);
      const endpoint = opts.endpoint || SETTINGS_ENDPOINT;
      const timeoutMs = opts.timeoutMs == null ? SETTINGS_REQUEST_TIMEOUT_MS : opts.timeoutMs;
      const body = serializeSettingsPayload(payload);
      const data = await requestJson(
        endpoint,
        {
          method: "POST",
          credentials: "same-origin",
          cache: "no-store",
          redirect: "error",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
        opts.signal,
        timeoutMs,
        fetchImpl,
        "settings route",
      );
      if (data.ok !== true) {
        const code = typeof data.error === "string" && data.error !== "" ? data.error : "SAVE_FAILED";
        throw attemptError(code, "settings route reported failure: " + code, { detail: code });
      }
      return data;
    }

    /**
     * 可取消的短延迟；signal 中止时以 code "aborted" 拒绝。
     * @param {number} ms
     * @param {AbortSignal|undefined} signal
     * @returns {Promise<void>}
     */
    function delay(ms, signal) {
      return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
          reject(attemptError("aborted", "settings request aborted"));
          return;
        }
        const wait = Math.max(0, Number(ms) || 0);
        let timer = null;
        const onAbort = () => {
          if (timer !== null) clearTimeout(timer);
          reject(attemptError("aborted", "settings request aborted"));
        };
        timer = setTimeout(() => {
          if (signal) signal.removeEventListener("abort", onAbort);
          resolve();
        }, wait);
        if (signal) signal.addEventListener("abort", onAbort, { once: true });
      });
    }

    /**
     * 重新 GET 并判断 desired 是否已在 Host 生效。按 verifyDelays 尝试多次；
     * 每次 GET 成功但内容仍是旧配置时继续重试（Host 热重载可能尚未完成）。
     * @param {{routes:Array<object>, webAssist:boolean}} desired
     * @param {{fetchImpl?:Function, endpoint?:string, signal?:AbortSignal, verifyDelays?:number[], verifyTimeoutMs?:number}} [options]
     * @returns {Promise<{applied:boolean, settings:object|null, error?:Error|null}>}
     */
    async function verifySaveApplied(desired, options) {
      const opts = options || {};
      const delays = Array.isArray(opts.verifyDelays) ? opts.verifyDelays : SETTINGS_VERIFY_DELAYS_MS;
      const signal = opts.signal;
      let lastSettings = null;
      let lastError = null;
      for (let attempt = 0; attempt < delays.length; attempt += 1) {
        const waitMs = Number(delays[attempt]);
        if (Number.isFinite(waitMs) && waitMs > 0) {
          await delay(waitMs, signal);
        } else if (signal && signal.aborted) {
          throw attemptError("aborted", "settings request aborted");
        }
        try {
          const settings = await fetchSettings({
            fetchImpl: opts.fetchImpl,
            endpoint: opts.endpoint,
            signal,
            timeoutMs: opts.verifyTimeoutMs == null ? SETTINGS_VERIFY_TIMEOUT_MS : opts.verifyTimeoutMs,
          });
          lastSettings = settings;
          lastError = null;
          if (settingsApplied(desired, settings.config)) {
            return { applied: true, settings };
          }
        } catch (error) {
          if (error && error.code === "aborted") throw error;
          lastError = error;
        }
      }
      return { applied: false, settings: lastSettings, error: lastError };
    }

    /**
     * 保存并处理 Host 热重载丢响应：
     * 1. 先校验草稿；无效时不发任何请求。
     * 2. POST 保存。若 POST 成功，再做短重试 GET 以取得服务端规范化后的状态；
     *    GET 失败/仍是旧值并不否定 POST 的成功（返回 settings:null）。
     * 3. 若 POST 失败，按延迟重试 GET 并比较 desired 与当前配置；只要有一次
     *    读取到 desired 已生效，就视为保存成功（recovered:true）。否则抛出原始
     *    POST 错误（保留 code/status）。明确的 4xx 只做一次立即 GET 确认，
     *    不做延迟重试；传输错误/超时/5xx/响应丢失按完整延迟序列重试。
     * 4. signal 中止时抛出 code "aborted"。
     * @param {{routes:Array<object>, webAssist:boolean}} desired
     * @param {{fetchImpl?:Function, endpoint?:string, signal?:AbortSignal, saveTimeoutMs?:number, verifyTimeoutMs?:number, verifyDelays?:number[]}} [options]
     * @returns {Promise<{applied:true, recovered:boolean, settings:object|null}>}
     */
    async function saveSettingsWithRecovery(desired, options) {
      const opts = options || {};
      const signal = opts.signal;
      if (signal && signal.aborted) throw attemptError("aborted", "settings request aborted");
      const validation = validateSettingsDraft(desired);
      if (!validation.ok) {
        const first = validation.errors[0] || { code: "INVALID_ROUTES" };
        const code = typeof first.code === "string" && first.code !== "" ? first.code : "INVALID_ROUTES";
        throw attemptError(code, "settings draft is invalid: " + code, { validation: true });
      }
      let postError = null;
      try {
        await postSettings(desired, {
          fetchImpl: opts.fetchImpl,
          endpoint: opts.endpoint,
          signal,
          timeoutMs: opts.saveTimeoutMs == null ? SETTINGS_REQUEST_TIMEOUT_MS : opts.saveTimeoutMs,
        });
      } catch (error) {
        if (error && error.code === "aborted") throw error;
        postError = error;
      }
      if (postError) {
        const status = typeof postError.status === "number" ? postError.status : 0;
        const definitive = status >= 400 && status < 500;
        const verification = await verifySaveApplied(desired, {
          fetchImpl: opts.fetchImpl,
          endpoint: opts.endpoint,
          signal,
          verifyDelays: definitive ? [0] : opts.verifyDelays,
          verifyTimeoutMs: opts.verifyTimeoutMs,
        });
        if (verification.applied) {
          return { applied: true, recovered: true, settings: verification.settings };
        }
        throw postError;
      }
      const verification = await verifySaveApplied(desired, {
        fetchImpl: opts.fetchImpl,
        endpoint: opts.endpoint,
        signal,
        verifyDelays: opts.verifyDelays,
        verifyTimeoutMs: opts.verifyTimeoutMs,
      });
      if (verification.applied) {
        return { applied: true, recovered: false, settings: verification.settings };
      }
      return { applied: true, recovered: false, settings: null };
    }

    /* =====================================================================
     * 翻译生命周期控制器
     * 每个展开的 reasoning body 一个实例：串行请求、挂载期缓存、可取消、
     * 失败后停住等待显式重试（不会自动无限重试）。
     * ===================================================================== */

    class ReasoningTranslation {
      /**
       * @param {{maxTextChars?:number, translate:(text:string, signal:AbortSignal)=>Promise<{text:string,provider?:string|null,model?:string|null,elapsedMs?:number|null}>, publish:(state:object)=>void}} options
       */
      constructor(options) {
        this.maxTextChars = options.maxTextChars || MAX_TEXT_CHARS;
        this.translate = options.translate;
        this.publish = options.publish;
        this.controller = new AbortController();
        /** @type {Map<string,{text:string,provider:string|null,model:string|null,elapsedMs:number|null}>} */
        this.cache = new Map();
        /** Fragments that failed during the current pass; retried only on explicit retry. */
        this.skipped = new Set();
        this.fragments = [];
        this.pending = false;
        this.failed = false;
        this.errorCode = null;
        this.provider = null;
        this.model = null;
        this.elapsedMs = null;
      }

      /**
       * 采用最新原文并翻译新出现的已完成分片。
       * @param {string} text
       * @param {boolean} running
       */
      update(text, running) {
        this.fragments = reasoningFragments(text, running, this.maxTextChars);
        this.pruneFailures();
        this.emit();
        this.run();
      }

      /** 丢弃已不存在于当前原文中的失败分片标记。 */
      pruneFailures() {
        if (this.skipped.size === 0) {
          this.failed = false;
          this.errorCode = null;
          return;
        }
        const present = new Set();
        for (const fragment of this.fragments) {
          if (fragment.complete && fragment.text.trim() !== "") present.add(fragment.text);
        }
        for (const key of Array.from(this.skipped)) {
          if (!present.has(key) || this.cache.has(key)) this.skipped.delete(key);
        }
        if (this.skipped.size === 0) {
          this.failed = false;
          this.errorCode = null;
        }
      }

      /** 显式重试：只重试尚未成功翻译的已完成分片（包括之前失败的）。 */
      retry() {
        if (this.isDisposed()) return;
        this.failed = false;
        this.errorCode = null;
        this.skipped.clear();
        this.emit();
        this.run();
      }

      /** 取消在途请求并阻止之后的所有发布。 */
      dispose() {
        this.controller.abort();
      }

      isDisposed() {
        return this.controller.signal.aborted;
      }

      /** @returns {object} */
      snapshot() {
        let text = "";
        for (const fragment of this.fragments) {
          const entry = fragment.complete ? this.cache.get(fragment.text) : undefined;
          text += (entry ? entry.text : fragment.text) + fragment.suffix;
        }
        return {
          text,
          pending: this.pending,
          failed: this.failed,
          errorCode: this.failed ? this.errorCode : null,
          provider: this.provider,
          model: this.model,
          elapsedMs: this.elapsedMs,
        };
      }

      emit() {
        if (this.isDisposed()) return;
        this.publish(this.snapshot());
      }

      findNext() {
        return this.fragments.find(
          (fragment) =>
            fragment.complete &&
            fragment.text.trim() !== "" &&
            isMostlyNonChinese(fragment.text) &&
            !this.cache.has(fragment.text) &&
            !this.skipped.has(fragment.text),
        );
      }

      async run() {
        if (this.pending || this.isDisposed()) return;
        let next = this.findNext();
        if (next === undefined) return;
        this.pending = true;
        this.emit();
        try {
          while (next !== undefined) {
            try {
              const result = await this.translate(next.text, this.controller.signal);
              if (this.isDisposed()) return;
              if (!result || typeof result.text !== "string" || result.text === "") {
                throw attemptError("invalid-output", "translation returned no text");
              }
              this.cache.set(next.text, {
                text: result.text,
                provider: typeof result.provider === "string" ? result.provider : null,
                model: typeof result.model === "string" ? result.model : null,
                elapsedMs: typeof result.elapsedMs === "number" ? result.elapsedMs : null,
              });
              this.provider = this.cache.get(next.text).provider;
              this.model = this.cache.get(next.text).model;
              this.elapsedMs = this.cache.get(next.text).elapsedMs;
            } catch (error) {
              if (this.isDisposed()) return;
              // One failed fragment must not stop the remaining fragments. Keep its
              // original text and continue; the failure stays visible and retryable.
              this.skipped.add(next.text);
              this.failed = true;
              this.errorCode = error && typeof error.code === "string" ? error.code : "TRANSLATION_FAILED";
            }
            this.emit();
            next = this.findNext();
          }
        } finally {
          this.pruneFailures();
          this.pending = false;
          this.emit();
        }
      }
    }

    /* =====================================================================
     * React 组件
     * ===================================================================== */

    /**
     * @param {Function|undefined} t - slot 注入的 locale 读取器（本插件命名空间）。
     * @returns {(key:string)=>string}
     */
    function makeT(t) {
      return function tr(key) {
        if (typeof t === "function") {
          try {
            const value = t(key);
            if (typeof value === "string" && value !== "" && value !== key) return value;
          } catch (_error) {
            /* fall through to the Chinese default */
          }
        }
        return Object.prototype.hasOwnProperty.call(TEXT_ZH, key) ? TEXT_ZH[key] : key;
      };
    }

    /**
     * 把设置加载/保存错误转为本地化文案：已知的本地校验错误使用专门提示，
     * 其它错误显示“载入/保存失败”并附上安全错误码（如有）。
     * @param {unknown} error - {code, status, validation?}
     * @param {"load"|"save"} phase
     * @param {(key:string)=>string} tr
     * @returns {string}
     */
    function describeSettingsError(error, phase, tr) {
      const read = typeof tr === "function" ? tr : makeT(undefined);
      const code = settingsErrorCode(error);
      if (phase === "save" && isPlainObject(error) && error.validation === true) {
        if (code === "DUPLICATE_ROUTE") return read("validationDuplicateRoute");
        if (code === "INVALID_WEB_ASSIST") return read("validationInvalidWebAssist");
        if (code === "EMPTY_ROUTES") return read("validationEmptyRoutes");
        if (code === "INVALID_ROUTE" || code === "INVALID_ROUTES") return read("validationInvalidRoute");
      }
      const detail = settingsErrorDetail(error);
      const parts = [];
      if (code !== "") parts.push(code);
      if (detail !== "" && detail !== code) parts.push(detail);
      const suffix = parts.length === 0 ? "" : " (" + parts.join(": ") + ")";
      return read(phase === "save" ? "saveFailed" : "loadFailed") + suffix;
    }

    /**
     * 设置页里保存结果的提示文案（"saved" / "savedAfterRecovery"）。
     * @param {string|null} notice
     * @param {(key:string)=>string} tr
     * @returns {string}
     */
    function settingsNoticeText(notice, tr) {
      if (notice === "savedAfterRecovery") return tr("savedAfterRecovery");
      if (notice === "saved") return tr("saved");
      return "";
    }

    /**
     * 轻量 createElement 包装：展平一层数组并过滤 null/undefined/布尔子节点，
     * 让设置页的纯 React.createElement 代码保持可读。仍只使用 React。
     * @param {any} type
     * @param {object|null} props
     * @param {...any} children
     * @returns {any}
     */
    function h(type, props, ...children) {
      const flat = [];
      for (const child of children) {
        if (Array.isArray(child)) {
          for (const item of child) {
            if (item !== null && item !== undefined && item !== false && item !== true) flat.push(item);
          }
        } else if (child !== null && child !== undefined && child !== false && child !== true) {
          flat.push(child);
        }
      }
      return React.createElement(type, props, ...flat);
    }

    /**
     * Markdown Factory 的本地化 chrome 文案；键名与 Chat 的默认 labels 一致。
     * @param {(key:string)=>string} tr
     * @returns {object}
     */
    function makeMarkdownLabels(tr) {
      return {
        code: {
          copyLabel: tr("copy"),
          copiedLabel: tr("copied"),
          toolbarLabels: {
            codeLabel: tr("codeTitle"),
            wrapLabel: tr("wrap"),
            unwrapLabel: tr("unwrap"),
          },
        },
        footnotes: tr("footnotes"),
      };
    }

    /**
     * 由“当前原文 + 控制器快照 + 用户是否点了查看原文”得到要显示的内容。
     * 纯函数，便于测试“失败显示原文 / 查看原文 / 查看译文”的取舍。
     * @param {string} text - 当前可见的原文（props.text）。
     * @param {{text?:string, pending?:boolean, failed?:boolean, provider?:string|null, model?:string|null}} state
     * @param {boolean} showOriginal - 用户是否主动切换到原文视图。
     * @returns {{failed:boolean, pending:boolean, showOriginalView:boolean, displayText:string, stateName:"failed"|"pending"|"ready", providerNote:string}}
     */
    function resolveReasoningView(text, state, showOriginal) {
      const failed = state.failed === true;
      const pending = state.pending === true;
      // A failed fragment keeps its original text, but already translated
      // fragments stay visible; only the user's toggle switches the whole view.
      const showOriginalView = showOriginal === true;
      const providerNote =
        state.provider || state.model
          ? [state.provider, state.model].filter(Boolean).join(" · ")
          : "";
      return {
        failed,
        pending,
        showOriginalView,
        displayText: showOriginalView ? text : typeof state.text === "string" ? state.text : text,
        stateName: failed ? "failed" : pending ? "pending" : "ready",
        providerNote,
      };
    }

    /**
     * 通过官方 Content Factory 渲染 Markdown；只有 Factory 缺失或同步抛错时
     * 才退回纯文本，保证原文始终可见（本插件不自行实现 Markdown）。
     * @param {Function|undefined} renderFactorySlot
     * @param {{text:string, running:boolean, labels:object}} input
     * @returns {any}
     */
    function renderReasoningContent(renderFactorySlot, input) {
      if (typeof renderFactorySlot === "function") {
        try {
          return renderFactorySlot(CONTENT_FACTORY, {
            text: input.text,
            running: input.running,
            labels: input.labels,
          });
        } catch (_error) {
          /* fall through to the plain-text safety net */
        }
      }
      return React.createElement(
        "div",
        { className: "dsh-cn-reason-plain" },
        input.text,
      );
    }

    /**
     * 非中文文本的展开思考正文：工具栏 + 译文/原文。
     * @param {{text:string, running:boolean, renderFactorySlot?:Function, tr:(key:string)=>string, labels:object, sessionId?:string}} props
     */
    function LocalReasoningBodyInner(props) {
      const text = props.text;
      const running = props.running;
      const renderFactorySlot = props.renderFactorySlot;
      const tr = props.tr;
      const labels = props.labels;
      const sessionId =
        typeof props.sessionId === "string" && props.sessionId.trim() !== "" ? props.sessionId.trim() : undefined;
      const sessionIdRef = React.useRef(sessionId);
      sessionIdRef.current = sessionId;
      const [state, setState] = React.useState(() => ({
        text,
        pending: false,
        failed: false,
        errorCode: null,
        provider: null,
        model: null,
        elapsedMs: null,
      }));
      const [showOriginal, setShowOriginal] = React.useState(false);
      const controllerRef = React.useRef(null);

      React.useEffect(() => {
        const controller = new ReasoningTranslation({
          maxTextChars: MAX_TEXT_CHARS,
          translate: (source, signal) =>
            enqueueTranslation(() =>
              translateViaHost(source, signal, { sessionId: sessionIdRef.current }),
            ),
          publish: setState,
        });
        controllerRef.current = controller;
        return () => {
          controller.dispose();
          controllerRef.current = null;
        };
      }, []);

      React.useEffect(() => {
        const controller = controllerRef.current;
        if (controller !== null) controller.update(text, running);
      }, [text, running]);

      const view = resolveReasoningView(text, state, showOriginal);
      const failed = view.failed;
      const pending = view.pending;
      const showOriginalView = view.showOriginalView;
      const displayText = view.displayText;
      const stateName = view.stateName;
      const toggleTitle = view.providerNote
        ? tr("localProvider") + " · " + view.providerNote
        : undefined;

      const toolbarChildren = [
        React.createElement(
          "button",
          {
            key: "toggle",
            type: "button",
            className: "dsh-cn-reason-toggle",
            disabled: (failed && state.text === text) || undefined,
            title: toggleTitle,
            onClick: () => {
              setShowOriginal((value) => !value);
            },
          },
          tr(showOriginalView ? "translation" : "original"),
        ),
      ];
      if (pending) {
        toolbarChildren.push(
          React.createElement("span", {
            key: "spinner",
            role: "status",
            "aria-label": tr("translating"),
            title: tr("translating"),
            className: "dsh-cn-reason-spinner",
          }),
        );
      }
      if (failed) {
        toolbarChildren.push(
          React.createElement(
            "span",
            {
              key: "failure",
              role: "status",
              className: "dsh-cn-reason-failure",
              title: state.errorCode || undefined,
            },
            tr("failed"),
          ),
          React.createElement(
            "button",
            {
              key: "retry",
              type: "button",
              className: "dsh-cn-reason-retry",
              onClick: () => {
                const controller = controllerRef.current;
                if (controller !== null) controller.retry();
              },
            },
            tr("retry"),
          ),
        );
      }

      return React.createElement(
        "div",
        {
          className: "dsh-cn-reason-root",
          "data-cn-reason-local": "true",
          "data-translation-state": stateName,
          "data-translation-view": showOriginalView ? "original" : "translated",
          "data-translation-provider": state.provider || undefined,
          "data-translation-model": state.model || undefined,
          "data-translation-elapsed-ms":
            state.elapsedMs === null || state.elapsedMs === undefined
              ? undefined
              : String(state.elapsedMs),
          "data-translation-error": failed ? state.errorCode || "TRANSLATION_FAILED" : undefined,
        },
        React.createElement("div", { className: "dsh-cn-reason-toolbar" }, toolbarChildren),
        renderReasoningContent(renderFactorySlot, { text: displayText, running, labels }),
      );
    }

    /**
     * slot 入口组件。只在展开时由 Chat 挂载（折叠/关闭即卸载并取消请求）。
     * 若整段思考主要为中文，直接走官方 Factory，不显示工具栏、不发请求。
     * @param {{text?:string, rawText?:string, running?:boolean, renderFactorySlot?:Function, t?:Function, sessionId?:string}} props
     */
    function LocalReasoningBody(props) {
      const text = typeof props.text === "string" ? props.text : "";
      const running = props.running === true;
      const renderFactorySlot = props.renderFactorySlot;
      const t = props.t;
      const sessionId = typeof props.sessionId === "string" ? props.sessionId : undefined;
      const tr = React.useMemo(() => makeT(t), [t]);
      const labels = React.useMemo(() => makeMarkdownLabels(tr), [tr]);
      const needsTranslation = React.useMemo(() => isMostlyNonChinese(text), [text]);
      if (!needsTranslation) {
        return renderReasoningContent(renderFactorySlot, { text, running, labels });
      }
      return React.createElement(LocalReasoningBodyInner, {
        text,
        running,
        renderFactorySlot,
        tr,
        labels,
        sessionId,
      });
    }

    /**
     * 插件管理页内的本插件设置页（slot `plugins.bundle.config`，key
     * `dsh-cn-reason-local`）。通过同源 GET/POST /cn-reason-local/settings
     * 自行读写，不依赖 ctx.configForms；目标语言固定 zh-CN，不提供语种选择；
     * 不显示也不发送 apiKey。
     *
     * 保存流程由 saveSettingsWithRecovery 负责：POST 成功会刷新一次；
     * POST 被热重载打断时会重新 GET 并比对，确认已生效则显示“已保存”。
     *
     * @param {{t?:Function, view?:string}} props - 框架注入的 locale 读取器；忽略 view
     */
    function SettingsPage(props) {
      const t = props && props.t;
      const tr = React.useMemo(() => makeT(t), [t]);
      const [state, setState] = React.useState(() => ({
        loading: true,
        data: null,
        draft: null,
        baseline: null,
        loadError: null,
        saving: false,
        saveError: null,
        notice: null,
      }));
      const [reloadNonce, setReloadNonce] = React.useState(0);
      const [localChoice, setLocalChoice] = React.useState(0);
      const [dshProvider, setDshProvider] = React.useState("");
      const [dshModel, setDshModel] = React.useState("");
      const mountedRef = React.useRef(true);
      const savingRef = React.useRef(false);
      const controllersRef = React.useRef(null);
      if (controllersRef.current === null) controllersRef.current = new Set();

      // 组件卸载（或 HMR 替换）时中止所有在途的读取/保存请求，避免晚到结果写状态。
      React.useEffect(() => {
        mountedRef.current = true;
        return () => {
          mountedRef.current = false;
          for (const controller of controllersRef.current) controller.abort();
          controllersRef.current.clear();
        };
      }, []);

      React.useEffect(() => {
        let active = true;
        const controller = new AbortController();
        controllersRef.current.add(controller);
        setState((previous) => {
          if (
            previous.loading &&
            previous.loadError === null &&
            previous.saveError === null &&
            previous.notice === null
          ) {
            return previous;
          }
          return {
            ...previous,
            loading: true,
            loadError: null,
            saveError: null,
            notice: null,
          };
        });
        fetchSettings({ signal: controller.signal })
          .then((result) => {
            if (!active || controller.signal.aborted || !mountedRef.current) return;
            const draft = configToDraft(result.config);
            setState((previous) => ({
              ...previous,
              loading: false,
              data: result,
              draft,
              baseline: draft,
              loadError: null,
              saving: false,
              saveError: null,
              notice: null,
            }));
            setLocalChoice(0);
            setDshProvider("");
            setDshModel("");
          })
          .catch((error) => {
            if (!active || controller.signal.aborted || !mountedRef.current) return;
            if (error && error.code === "aborted") return;
            setState((previous) => ({
              ...previous,
              loading: false,
              loadError: {
                code: error && typeof error.code === "string" ? error.code : "LOAD_FAILED",
                status: error && typeof error.status === "number" ? error.status : undefined,
                detail: error && typeof error.detail === "string" ? error.detail : undefined,
              },
            }));
          })
          .finally(() => {
            controllersRef.current.delete(controller);
          });
        return () => {
          active = false;
          controller.abort();
          controllersRef.current.delete(controller);
        };
      }, [reloadNonce]);

      const available = state.data === null ? EMPTY_AVAILABLE : state.data.available;
      const capabilities = state.data === null ? EMPTY_CAPABILITIES : state.data.capabilities;
      const draft = state.draft;
      const routes = draft === null ? [] : draft.routes;
      const dirty = draft !== null && state.baseline !== null && !settingsEqual(draft, state.baseline);
      const busy = state.loading || state.saving;
      const saveAllowed = canSaveSettings(capabilities);
      const addDshAllowed = canAddDshRoutes(capabilities);
      const webAllowed = canEnableWebAssist(capabilities);
      const warnings = capabilityWarnings(capabilities);
      const dshHasModels = available.dsh.some((entry) => entry.models.length > 0);

      // 新增下拉只展示尚未加入路由的模型；当前路由列表始终完整显示（即使模型
      // 当前不在 available 中、或 Host 服务不可用）。
      const localCandidates = [];
      const dshCandidates = [];
      if (draft !== null) {
        for (const entry of available.local) {
          const candidate = makeLocalRoute(entry);
          if (candidate !== null && findRouteIndex(routes, candidate) < 0) localCandidates.push(entry);
        }
        for (const providerEntry of available.dsh) {
          const models = providerEntry.models.filter((model) => {
            const candidate = makeDshRoute(providerEntry.provider, model.id);
            return candidate !== null && findRouteIndex(routes, candidate) < 0;
          });
          if (models.length > 0) {
            dshCandidates.push({
              provider: providerEntry.provider,
              displayName: providerEntry.displayName,
              models,
            });
          }
        }
      }
      const localSelection = resolveLocalSelection(localCandidates, localChoice);
      const dshSelection = resolveDshSelection(dshCandidates, dshProvider, dshModel);
      const resolvedDshProvider = dshSelection === null ? "" : dshSelection.provider;
      const resolvedDshModel = dshSelection === null ? "" : dshSelection.model;

      // 选择项随新增/删除/重新载入变化时，把下拉状态同步到仍然合法的选项。
      React.useEffect(() => {
        if (dshSelection === null) return;
        if (dshProvider !== resolvedDshProvider) setDshProvider(resolvedDshProvider);
        if (dshModel !== resolvedDshModel) setDshModel(resolvedDshModel);
      }, [dshProvider, dshModel, resolvedDshProvider, resolvedDshModel]);

      const updateDraft = (mutator) => {
        setState((previous) => {
          if (previous.draft === null) return previous;
          const nextDraft = mutator(previous.draft);
          if (nextDraft === undefined || nextDraft === null || nextDraft === previous.draft) return previous;
          return {
            ...previous,
            draft: nextDraft,
            saveError: null,
            notice: null,
          };
        });
      };

      const handleReload = () => {
        if (state.loading || state.saving) return;
        setReloadNonce((value) => value + 1);
      };

      const handleSave = () => {
        if (savingRef.current || state.loading || state.saving) return;
        if (state.data === null || state.draft === null) return;
        if (!canSaveSettings(state.data.capabilities)) return;
        const nextDraft = state.draft;
        const validation = validateSettingsDraft(nextDraft);
        if (!validation.ok) {
          const first = validation.errors[0] || { code: "INVALID_ROUTES" };
          setState((previous) => ({
            ...previous,
            saving: false,
            notice: null,
            saveError: {
              code: typeof first.code === "string" ? first.code : "INVALID_ROUTES",
              validation: true,
            },
          }));
          return;
        }
        savingRef.current = true;
        const controller = new AbortController();
        controllersRef.current.add(controller);
        setState((previous) => ({
          ...previous,
          saving: true,
          saveError: null,
          notice: null,
        }));
        saveSettingsWithRecovery(nextDraft, { signal: controller.signal })
          .then((outcome) => {
            if (controller.signal.aborted || !mountedRef.current) return;
            setState((previous) => {
              if (previous.data === null || previous.draft === null) {
                return { ...previous, saving: false };
              }
              let nextData;
              if (outcome.settings) {
                nextData = outcome.settings;
              } else {
                // POST 已成功，但保存后的刷新读取失败或仍是旧值：先把草稿视为
                // 已保存的基线，保留现有的 available/capabilities。
                nextData = {
                  config: normalizeSettingsConfig({
                    ...previous.data.config,
                    routes: previous.draft.routes,
                    webAssist: previous.draft.webAssist,
                  }),
                  available: previous.data.available,
                  capabilities: previous.data.capabilities,
                };
              }
              const nextDraft = configToDraft(nextData.config);
              return {
                ...previous,
                saving: false,
                data: nextData,
                draft: nextDraft,
                baseline: nextDraft,
                saveError: null,
                loadError: null,
                notice: outcome.recovered ? "savedAfterRecovery" : "saved",
              };
            });
          })
          .catch((error) => {
            if (controller.signal.aborted || !mountedRef.current) return;
            if (error && error.code === "aborted") return;
            setState((previous) => ({
              ...previous,
              saving: false,
              notice: null,
              saveError: {
                code: error && typeof error.code === "string" ? error.code : "SAVE_FAILED",
                status: error && typeof error.status === "number" ? error.status : undefined,
                detail: error && typeof error.detail === "string" ? error.detail : undefined,
                validation: error && error.validation === true,
              },
            }));
          })
          .finally(() => {
            savingRef.current = false;
            controllersRef.current.delete(controller);
          });
      };

      const handleAddLocal = () => {
        if (busy || localSelection.entry === null) return;
        const route = makeLocalRoute(localSelection.entry);
        if (route === null) return;
        updateDraft((previous) => {
          if (findRouteIndex(previous.routes, route) >= 0) return previous;
          return { ...previous, routes: appendRoute(previous.routes, route) };
        });
      };

      const handleDshProviderChange = (event) => {
        const provider = event && event.target ? event.target.value : "";
        const selection = resolveDshSelection(dshCandidates, provider, "");
        setDshProvider(selection === null ? provider : selection.provider);
        setDshModel(selection === null ? "" : selection.model);
      };

      const handleDshModelChange = (event) => {
        setDshModel(event && event.target ? event.target.value : "");
      };

      const handleAddDsh = () => {
        if (busy || !addDshAllowed || dshSelection === null || dshSelection.model === "") return;
        const route = makeDshRoute(dshSelection.provider, dshSelection.model);
        if (route === null) return;
        updateDraft((previous) => {
          if (findRouteIndex(previous.routes, route) >= 0) return previous;
          return { ...previous, routes: appendRoute(previous.routes, route) };
        });
        setDshProvider(dshSelection.provider);
        setDshModel("");
      };

      const handleMove = (index, delta) => {
        if (busy) return;
        updateDraft((previous) => {
          const nextRoutes = moveRoute(previous.routes, index, delta);
          if (nextRoutes === previous.routes) return previous;
          return { ...previous, routes: nextRoutes };
        });
      };

      const handleRemove = (index) => {
        if (busy) return;
        updateDraft((previous) => {
          const nextRoutes = removeRoute(previous.routes, index);
          if (nextRoutes === previous.routes) return previous;
          return { ...previous, routes: nextRoutes };
        });
      };

      const handleToggleWebAssist = (event) => {
        if (busy) return;
        const checked = Boolean(event && event.target && event.target.checked);
        if (checked && !webAllowed) return;
        updateDraft((previous) => ({ ...previous, webAssist: checked }));
      };

      let stateName = "loading";
      if (state.saving) stateName = "saving";
      else if (state.loading) stateName = "loading";
      else if (state.loadError !== null) stateName = "load-error";
      else if (state.saveError !== null) stateName = "save-error";
      else if (state.notice !== null) stateName = "saved";
      else if (state.data !== null && draft !== null) stateName = "ready";

      const children = [];
      children.push(
        h(
          "header",
          { className: "dsh-cn-reason-settings-head", key: "head" },
          h("h2", { className: "dsh-cn-reason-settings-title" }, tr("settingsTitle")),
          h("p", { className: "dsh-cn-reason-settings-intro" }, tr("settingsIntro")),
        ),
      );

      // 尚无可用数据：显示载入中或首次加载错误 + 重载按钮。
      if (state.data === null || draft === null || state.baseline === null) {
        if (state.loadError !== null && !state.loading) {
          children.push(
            h(
              "div",
              {
                className: "dsh-cn-reason-settings-alert",
                "data-settings-load-error": "true",
                role: "alert",
                key: "load-error",
              },
              h(
                "p",
                { className: "dsh-cn-reason-settings-error", "data-settings-error": "load" },
                describeSettingsError(state.loadError, "load", tr),
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-secondary",
                  "data-reload-settings": "true",
                  onClick: handleReload,
                  disabled: state.loading || state.saving,
                },
                tr("reload"),
              ),
            ),
          );
        } else {
          children.push(
            h(
              "p",
              {
                className: "dsh-cn-reason-settings-status",
                role: "status",
                key: "loading",
              },
              tr("loading"),
            ),
          );
        }
        return h(
          "section",
          {
            className: "dsh-cn-reason-settings",
            "data-cn-reason-local-settings": "true",
            "data-settings-state": stateName,
            "data-settings-dirty": "false",
            "aria-busy": busy ? "true" : "false",
          },
          children,
        );
      }

      // 能力提示（web / llm / configEditor 缺失时）。
      if (warnings.length > 0) {
        children.push(
          h(
            "ul",
            {
              className: "dsh-cn-reason-settings-warnings",
              role: "status",
              "data-capability-warnings": "true",
              key: "capability-warnings",
            },
            warnings.map((name) => {
              const messageKey = capabilityWarningKey(name);
              return h(
                "li",
                { key: name, "data-capability-missing": name },
                messageKey === null ? name : tr(messageKey),
              );
            }),
          ),
        );
      }

      // 已配置路由（有序列表）。
      const routeItems = routes.map((route, index) => {
        const kind = routeKindOf(route);
        const label = routeDisplayLabel(route, available);
        const meta = routeDisplayMeta(route);
        return h(
          "li",
          {
            key: (routeIdentity(route) || "route") + ":" + index,
            className: "dsh-cn-reason-settings-route",
            "data-route-kind": kind || "",
            "data-route-index": index,
            "data-route-provider": route.provider,
            "data-route-model": route.model,
          },
          h(
            "span",
            { className: "dsh-cn-reason-settings-badge", "data-route-badge": kind || "" },
            kind === ROUTE_KIND_DSH ? tr("badgeDsh") : tr("badgeLocal"),
          ),
          h(
            "span",
            { className: "dsh-cn-reason-settings-route-main" },
            h("span", { className: "dsh-cn-reason-settings-route-label", title: label }, label),
            meta === ""
              ? null
              : h("span", { className: "dsh-cn-reason-settings-route-meta", title: meta }, meta),
          ),
          h(
            "span",
            { className: "dsh-cn-reason-settings-route-actions" },
            h(
              "button",
              {
                type: "button",
                className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-ghost",
                "data-route-action": "up",
                "aria-label": tr("moveUp") + ": " + label,
                title: tr("moveUp"),
                disabled: busy || index === 0,
                onClick: () => handleMove(index, -1),
              },
              tr("moveUp"),
            ),
            h(
              "button",
              {
                type: "button",
                className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-ghost",
                "data-route-action": "down",
                "aria-label": tr("moveDown") + ": " + label,
                title: tr("moveDown"),
                disabled: busy || index === routes.length - 1,
                onClick: () => handleMove(index, 1),
              },
              tr("moveDown"),
            ),
            h(
              "button",
              {
                type: "button",
                className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-ghost",
                "data-route-action": "remove",
                "aria-label": tr("remove") + ": " + label,
                title: tr("remove"),
                disabled: busy,
                onClick: () => handleRemove(index),
              },
              tr("remove"),
            ),
          ),
        );
      });
      children.push(
        h(
          "div",
          { className: "dsh-cn-reason-settings-section", "data-settings-section": "routes", key: "routes" },
          h("h3", { className: "dsh-cn-reason-settings-subtitle" }, tr("routesTitle")),
          h("p", { className: "dsh-cn-reason-settings-hint" }, tr("routesHint")),
          routes.length === 0
            ? h(
                "p",
                { className: "dsh-cn-reason-settings-note", "data-routes-empty": "true" },
                tr("routesEmpty"),
              )
            : h(
                "ol",
                { className: "dsh-cn-reason-settings-routes", "data-settings-routes": "true" },
                routeItems,
              ),
        ),
      );

      // 添加本地模型（来自 available.local）。
      let localBody;
      if (available.local.length === 0) {
        localBody = h(
          "p",
          { className: "dsh-cn-reason-settings-note", "data-add-local-empty": "true" },
          tr("addLocalEmpty"),
        );
      } else if (localCandidates.length === 0) {
        localBody = h(
          "p",
          { className: "dsh-cn-reason-settings-note", "data-add-local-empty": "true" },
          tr("allLocalAdded"),
        );
      } else {
        const localOptions = localCandidates.map((entry, index) => {
          const candidate = makeLocalRoute(entry);
          const label =
            candidate === null ? entry.provider + " / " + entry.model : routeDisplayLabel(candidate, available);
          return h(
            "option",
            { key: (candidate === null ? entry.provider + "/" + entry.model : routeIdentity(candidate)) + ":" + index, value: String(index) },
            label,
          );
        });
        localBody = h(
          "div",
          { className: "dsh-cn-reason-settings-add" },
          h(
            "label",
            { className: "dsh-cn-reason-settings-field", htmlFor: "dsh-cn-reason-local-add-local" },
            h("span", { className: "dsh-cn-reason-settings-field-label" }, tr("localProvider")),
            h(
              "select",
              {
                id: "dsh-cn-reason-local-add-local",
                "data-add-local-select": "true",
                value: String(localSelection.index),
                disabled: busy,
                onChange: (event) => setLocalChoice(Number(event.target.value)),
              },
              localOptions,
            ),
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-primary",
              "data-add-local": "true",
              disabled: busy || localSelection.entry === null,
              onClick: handleAddLocal,
            },
            tr("add"),
          ),
        );
      }
      children.push(
        h(
          "div",
          { className: "dsh-cn-reason-settings-section", "data-settings-section": "add-local", key: "add-local" },
          h("h3", { className: "dsh-cn-reason-settings-subtitle" }, tr("addLocalTitle")),
          h("p", { className: "dsh-cn-reason-settings-hint" }, tr("addLocalHint")),
          localBody,
        ),
      );

      // 添加 DSH 在线模型（来自 available.dsh；provider + model 选择）。
      let dshBody;
      if (!dshHasModels) {
        dshBody = h(
          "p",
          { className: "dsh-cn-reason-settings-note", "data-add-dsh-empty": "true" },
          tr("addDshEmpty"),
        );
      } else if (dshSelection === null) {
        dshBody = h(
          "p",
          { className: "dsh-cn-reason-settings-note", "data-add-dsh-empty": "true" },
          tr("allDshAdded"),
        );
      } else {
        const providerOptions = dshCandidates.map((entry) =>
          h("option", { key: entry.provider, value: entry.provider }, entry.displayName),
        );
        const modelOptions = dshSelection.models.map((model) =>
          h("option", { key: model.id, value: model.id }, model.name),
        );
        dshBody = h(
          "div",
          { className: "dsh-cn-reason-settings-add" },
          h(
            "label",
            { className: "dsh-cn-reason-settings-field", htmlFor: "dsh-cn-reason-local-add-dsh-provider" },
            h("span", { className: "dsh-cn-reason-settings-field-label" }, tr("dshProviderLabel")),
            h(
              "select",
              {
                id: "dsh-cn-reason-local-add-dsh-provider",
                "data-add-dsh-provider": "true",
                value: dshSelection.provider,
                disabled: busy,
                onChange: handleDshProviderChange,
              },
              providerOptions,
            ),
          ),
          h(
            "label",
            { className: "dsh-cn-reason-settings-field", htmlFor: "dsh-cn-reason-local-add-dsh-model" },
            h("span", { className: "dsh-cn-reason-settings-field-label" }, tr("dshModelLabel")),
            h(
              "select",
              {
                id: "dsh-cn-reason-local-add-dsh-model",
                "data-add-dsh-model": "true",
                value: dshSelection.model,
                disabled: busy || dshSelection.models.length === 0,
                onChange: handleDshModelChange,
              },
              modelOptions,
            ),
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-primary",
              "data-add-dsh": "true",
              disabled: busy || !addDshAllowed || dshSelection.model === "",
              title: addDshAllowed ? undefined : tr("capabilityLlm"),
              onClick: handleAddDsh,
            },
            tr("add"),
          ),
        );
      }
      children.push(
        h(
          "div",
          { className: "dsh-cn-reason-settings-section", "data-settings-section": "add-dsh", key: "add-dsh" },
          h("h3", { className: "dsh-cn-reason-settings-subtitle" }, tr("addDshTitle")),
          h("p", { className: "dsh-cn-reason-settings-note", "data-dsh-note": "true" }, tr("dshNote")),
          dshBody,
        ),
      );

      // 全局联网辅助检索开关 + 隐私提示。
      const webToggleDisabled = busy || (!webAllowed && !draft.webAssist);
      children.push(
        h(
          "div",
          { className: "dsh-cn-reason-settings-section", "data-settings-section": "web-assist", key: "web-assist" },
          h("h3", { className: "dsh-cn-reason-settings-subtitle" }, tr("webAssistTitle")),
          h(
            "label",
            { className: "dsh-cn-reason-settings-toggle", htmlFor: "dsh-cn-reason-local-web-assist" },
            h("input", {
              id: "dsh-cn-reason-local-web-assist",
              type: "checkbox",
              "data-web-assist": "true",
              checked: draft.webAssist,
              disabled: webToggleDisabled,
              title: webAllowed ? undefined : tr("capabilityWeb"),
              onChange: handleToggleWebAssist,
            }),
            h("span", null, tr("webAssistLabel")),
          ),
          h(
            "p",
            {
              className: "dsh-cn-reason-settings-privacy",
              "data-web-assist-warning": "true",
              "data-web-assist-enabled": draft.webAssist ? "true" : "false",
            },
            tr("webAssistPrivacy"),
          ),
        ),
      );

      // Host 总超时预算（只读展示；由 Host 配置决定）。
      if (state.data.config.totalTimeoutMs !== null) {
        children.push(
          h(
            "p",
            { className: "dsh-cn-reason-settings-note", "data-settings-timeout": "true", key: "timeout" },
            tr("timeoutLabel") +
              ": " +
              state.data.config.totalTimeoutMs +
              " ms — " +
              tr("timeoutHint"),
          ),
        );
      }

      // 保存/载入状态与错误。
      if (state.saveError !== null) {
        children.push(
          h(
            "p",
            {
              className: "dsh-cn-reason-settings-error",
              role: "alert",
              "data-settings-error": "save",
              key: "save-error",
            },
            describeSettingsError(state.saveError, "save", tr),
          ),
        );
      }
      if (state.loadError !== null && !state.loading) {
        children.push(
          h(
            "p",
            {
              className: "dsh-cn-reason-settings-error",
              role: "alert",
              "data-settings-error": "load",
              key: "reload-error",
            },
            describeSettingsError(state.loadError, "load", tr),
          ),
        );
      }
      if (state.notice !== null) {
        children.push(
          h(
            "p",
            {
              className: "dsh-cn-reason-settings-ok",
              role: "status",
              "data-settings-notice": state.notice,
              key: "notice",
            },
            settingsNoticeText(state.notice, tr),
          ),
        );
      }
      if (state.loading && !state.saving) {
        children.push(
          h(
            "p",
            { className: "dsh-cn-reason-settings-status", role: "status", key: "loading-status" },
            tr("loading"),
          ),
        );
      }

      // 保存 / 重新载入。
      children.push(
        h(
          "div",
          { className: "dsh-cn-reason-settings-footer", key: "footer" },
          h(
            "button",
            {
              type: "button",
              className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-primary",
              "data-save-settings": "true",
              disabled: busy || !dirty || !saveAllowed,
              title: saveAllowed ? undefined : tr("capabilityConfigEditor"),
              onClick: handleSave,
            },
            state.saving ? tr("saving") : tr("save"),
          ),
          h(
            "button",
            {
              type: "button",
              className: "dsh-cn-reason-settings-btn dsh-cn-reason-settings-btn-secondary",
              "data-reload-settings": "true",
              disabled: busy,
              onClick: handleReload,
            },
            tr("reload"),
          ),
          dirty
            ? h(
                "span",
                { className: "dsh-cn-reason-settings-dirty", "data-settings-unsaved": "true" },
                tr("unsavedChanges"),
              )
            : null,
        ),
      );

      return h(
        "section",
        {
          className: "dsh-cn-reason-settings",
          "data-cn-reason-local-settings": "true",
          "data-settings-state": stateName,
          "data-settings-dirty": dirty ? "true" : "false",
          "aria-busy": busy ? "true" : "false",
        },
        children,
      );
    }

    /* =====================================================================
     * 样式：由 apply 注入，随 effect 卸载移除（不在 factory 中碰 DOM）
     * ===================================================================== */

    const STYLES = [
      ".dsh-cn-reason-toolbar{display:flex;flex-wrap:wrap;align-items:center;gap:4px;min-height:28px;margin-bottom:4px}",
      ".dsh-cn-reason-toolbar>.dsh-cn-reason-toggle,.dsh-cn-reason-toolbar>.dsh-cn-reason-retry{background:transparent;border:0;border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-tertiary);font:inherit;font-size:13px;line-height:20px;min-height:24px;padding:0 6px;cursor:pointer}",
      ".dsh-cn-reason-toolbar>.dsh-cn-reason-toggle{margin-inline-start:-10px}",
      ".dsh-cn-reason-toolbar>.dsh-cn-reason-toggle:hover:not(:disabled),.dsh-cn-reason-toolbar>.dsh-cn-reason-toggle:active:not(:disabled),.dsh-cn-reason-toolbar>.dsh-cn-reason-toggle:focus-visible:not(:disabled),.dsh-cn-reason-toolbar>.dsh-cn-reason-retry:hover:not(:disabled),.dsh-cn-reason-toolbar>.dsh-cn-reason-retry:active:not(:disabled),.dsh-cn-reason-toolbar>.dsh-cn-reason-retry:focus-visible:not(:disabled){color:var(--dsw-alias-label-secondary)}",
      ".dsh-cn-reason-toolbar>.dsh-cn-reason-toggle:disabled{opacity:.5;cursor:default}",
      ".dsh-cn-reason-failure{color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:20px}",
      ".dsh-cn-reason-spinner{display:inline-block;width:14px;height:14px;box-sizing:border-box;border:1.5px solid currentColor;border-right-color:transparent;border-radius:50%;color:var(--dsw-alias-label-tertiary);animation:dsh-cn-reason-spin 1s linear infinite}",
      "@keyframes dsh-cn-reason-spin{to{transform:rotate(360deg)}}",
      "@media (prefers-reduced-motion: reduce){.dsh-cn-reason-spinner{animation:none}}",
      ".dsh-cn-reason-plain{white-space:pre-wrap;word-break:break-word;color:var(--dsw-alias-label-primary);font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px))}",
      /* ---- settings page ---- */
      ".dsh-cn-reason-settings{display:flex;flex-direction:column;gap:16px;min-width:0;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px}",
      ".dsh-cn-reason-settings *,.dsh-cn-reason-settings *::before,.dsh-cn-reason-settings *::after{box-sizing:border-box}",
      ".dsh-cn-reason-settings-head{display:flex;flex-direction:column;gap:4px;min-width:0}",
      ".dsh-cn-reason-settings-title{margin:0;font-size:14px;font-weight:500;line-height:20px}",
      ".dsh-cn-reason-settings-intro{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-section{display:flex;flex-direction:column;gap:8px;min-width:0}",
      ".dsh-cn-reason-settings-subtitle{margin:0;font-size:13px;font-weight:500;line-height:20px}",
      ".dsh-cn-reason-settings-hint{margin:0;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-note{margin:0;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-status{margin:0;color:var(--dsw-alias-label-secondary);font-size:13px;line-height:20px}",
      ".dsh-cn-reason-settings-alert{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:8px;padding:8px 10px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-error-primary) 25%,transparent);border-radius:var(--dsw-radius-md);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 8%,transparent)}",
      ".dsh-cn-reason-settings-alert>.dsh-cn-reason-settings-error{flex:1 1 200px}",
      ".dsh-cn-reason-settings-error{margin:0;color:var(--dsw-alias-state-error-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-ok{margin:0;color:var(--dsw-alias-state-success-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-warnings{margin:0;padding:8px 10px 8px 24px;display:flex;flex-direction:column;gap:4px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 28%,transparent);border-radius:var(--dsw-radius-md);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-warnings>li{margin:0}",
      ".dsh-cn-reason-settings-routes{list-style:none;margin:0;padding:0;border-top:.5px solid var(--dsw-alias-border-l2)}",
      ".dsh-cn-reason-settings-route{display:flex;flex-wrap:wrap;align-items:center;gap:8px 10px;min-width:0;padding:8px 2px;border-bottom:.5px solid var(--dsw-alias-border-l2)}",
      ".dsh-cn-reason-settings-badge{display:inline-flex;align-items:center;gap:5px;flex:none;max-width:100%;border:.5px solid var(--dsw-alias-border-l3);border-radius:var(--dsw-radius-sm);background:var(--dsw-alias-bg-module-platform);color:var(--dsw-alias-label-secondary);font-size:11px;line-height:18px;padding:0 6px;white-space:nowrap}",
      '.dsh-cn-reason-settings-badge::before{content:"";display:inline-block;flex:none;width:6px;height:6px;border-radius:50%;background:var(--dsw-alias-label-tertiary)}',
      '.dsh-cn-reason-settings-route[data-route-kind="local"] .dsh-cn-reason-settings-badge::before{background:var(--dsw-alias-state-success-primary)}',
      '.dsh-cn-reason-settings-route[data-route-kind="dsh"] .dsh-cn-reason-settings-badge::before{background:var(--dsw-alias-state-business-primary)}',
      ".dsh-cn-reason-settings-route-main{display:flex;flex-direction:column;gap:1px;flex:1 1 160px;min-width:0}",
      ".dsh-cn-reason-settings-route-label{font-size:13px;line-height:20px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-route-meta{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-route-actions{display:flex;flex:none;flex-wrap:wrap;align-items:center;gap:2px;margin-inline-start:auto}",
      ".dsh-cn-reason-settings-btn{appearance:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-height:28px;padding:0 10px;border:.5px solid transparent;border-radius:var(--dsw-radius-sm);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;white-space:nowrap;cursor:pointer}",
      ".dsh-cn-reason-settings-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}",
      ".dsh-cn-reason-settings-btn:focus-visible{outline:var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}",
      ".dsh-cn-reason-settings-btn:disabled{opacity:.45;cursor:default}",
      ".dsh-cn-reason-settings-btn-primary{background:var(--dsw-alias-button-primary-fill);color:var(--dsw-alias-label-primary-foreground)}",
      ".dsh-cn-reason-settings-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover)}",
      ".dsh-cn-reason-settings-btn-secondary{border-color:var(--dsw-alias-border-l3)}",
      ".dsh-cn-reason-settings-btn-ghost{min-height:24px;padding:0 6px;border-color:transparent;color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}",
      ".dsh-cn-reason-settings-btn-ghost:hover:not(:disabled){color:var(--dsw-alias-label-primary)}",
      '.dsh-cn-reason-settings-route-actions [data-route-action="remove"]:hover:not(:disabled){color:var(--dsw-alias-state-error-primary)}',
      ".dsh-cn-reason-settings-add{display:flex;flex-wrap:wrap;align-items:flex-end;gap:8px;min-width:0}",
      ".dsh-cn-reason-settings-field{display:flex;flex:1 1 180px;flex-direction:column;gap:4px;min-width:0}",
      ".dsh-cn-reason-settings-field-label{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}",
      ".dsh-cn-reason-settings select{width:100%;min-width:0;height:32px;padding:0 8px;border:.5px solid var(--dsw-alias-border-l4);border-radius:var(--dsw-radius-md);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;outline:none}",
      ".dsh-cn-reason-settings select:focus-visible{border-color:var(--dsw-alias-state-business-primary);box-shadow:inset 0 0 0 .5px var(--dsw-alias-state-business-primary)}",
      ".dsh-cn-reason-settings select:disabled{opacity:.55;cursor:default}",
      ".dsh-cn-reason-settings-add>.dsh-cn-reason-settings-btn{flex:none;min-height:32px;align-self:flex-end}",
      ".dsh-cn-reason-settings-toggle{display:inline-flex;align-items:center;gap:8px;align-self:flex-start;font-size:13px;line-height:20px;cursor:pointer}",
      '.dsh-cn-reason-settings-toggle input[type="checkbox"]{flex:none;width:16px;height:16px;margin:0;accent-color:var(--dsw-alias-brand-primary)}',
      ".dsh-cn-reason-settings-toggle:has(input:disabled){color:var(--dsw-alias-label-tertiary);cursor:default}",
      ".dsh-cn-reason-settings-privacy{margin:0;padding:8px 10px;border:.5px solid color-mix(in srgb,var(--dsw-alias-state-warn-primary) 28%,transparent);border-radius:var(--dsw-radius-md);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent);color:var(--dsw-alias-label-primary);font-size:12px;line-height:18px;overflow-wrap:anywhere}",
      ".dsh-cn-reason-settings-footer{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:4px}",
      ".dsh-cn-reason-settings-dirty{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}",
    ].join("");

    /**
     * 注入样式标签；同源页面里若已存在同一 data-plugin-css 标签则复用。
     * 返回清理函数；无 document 的环境（Node 测试）安全返回空清理。
     * @returns {() => void}
     */
    function installStyles() {
      if (typeof document === "undefined" || !document.head) return () => {};
      const selector = 'style[data-plugin-css="' + STYLE_ID + '"]';
      const existing = document.querySelector(selector);
      if (existing) return () => {};
      const tag = document.createElement("style");
      tag.setAttribute("data-plugin", PACKAGE_ID);
      tag.setAttribute("data-plugin-css", STYLE_ID);
      tag.textContent = STYLES;
      document.head.appendChild(tag);
      return () => {
        if (tag.parentNode) tag.parentNode.removeChild(tag);
      };
    }

    /* =====================================================================
     * 插件入口
     * ===================================================================== */

    /** 依赖的客户端服务：slot 注册 + locale 字典。 */
    const inject = ["slots", "locale"];

    /**
     * 安装 locale 字典、样式、思考正文替换条目与插件管理页设置页。所有副作用
     * 都由 ctx 的 effect / slot 生命周期托管；停用插件或 HMR 替换时会自动清理。
     * 设置页注册到插件管理页声明的 `plugins.bundle.config` 子 slot（以 npm 包名
     * 为 key）；`ctx.slots.inject` 会等待该 slot 出现，因此 package.json 的
     * dsh.client.inject 需包含插件管理页所需客户端包（由包元数据维护）。
     * @param {any} ctx - DSH client plugin context。
     */
    function apply(ctx) {
      ctx.effect(
        () => ctx.locale.register(LOCALE_NS, { en: TEXT_EN, zh: TEXT_ZH }),
        "dsh-cn-reason-local: locale",
      );
      ctx.effect(() => installStyles(), "dsh-cn-reason-local: styles");
      ctx.slots.inject(SLOT_NAME, () =>
        ctx.slots.register(
          {
            name: SLOT_NAME,
            priority: SLOT_PRIORITY,
            locale: LOCALE_NS,
            // DSH 传入当前会话 id；仅用于 Host 联网检索时绑定当前 live agent 的
            // initiator 上下文（DeepSeek 账号型搜索需要），不参与翻译内容。
            inject: (sessionId) => ({ sessionId: typeof sessionId === "string" ? sessionId : undefined }),
          },
          LocalReasoningBody,
        ),
      );
      ctx.slots.inject(SETTINGS_PAGE_SLOT, () =>
        ctx.slots.register(
          {
            name: SETTINGS_PAGE_SLOT,
            key: SETTINGS_PAGE_KEY,
            locale: LOCALE_NS,
          },
          SettingsPage,
        ),
      );
    }

    /* =====================================================================
     * 导出
     * 运行时只需要 inject / apply；__internals 仅供 Node 测试读取（不可枚举，
     * 不会被插件加载器或 Cordis 当作插件字段）。
     * ===================================================================== */

    const moduleExports = { inject, apply };
    Object.defineProperty(moduleExports, "__internals", {
      value: {
        PACKAGE_ID,
        SLOT_NAME,
        CONTENT_FACTORY,
        SLOT_PRIORITY,
        LOCALE_NS,
        TRANSLATE_ENDPOINT,
        SETTINGS_ENDPOINT,
        SETTINGS_PAGE_SLOT,
        SETTINGS_PAGE_KEY,
        TARGET_LANGUAGE,
        MAX_TEXT_CHARS,
        CLIENT_REQUEST_TIMEOUT_MS,
        SETTINGS_REQUEST_TIMEOUT_MS,
        SETTINGS_VERIFY_TIMEOUT_MS,
        SETTINGS_VERIFY_DELAYS_MS,
        MIN_FOREIGN_UNITS,
        STYLE_ID,
        ROUTE_KIND_LOCAL,
        ROUTE_KIND_DSH,
        LOCAL_ROUTE_FIELDS,
        DSH_ROUTE_FIELDS,
        CAPABILITY_WARNING_KEYS,
        EMPTY_AVAILABLE,
        EMPTY_CAPABILITIES,
        TEXT_EN,
        TEXT_ZH,
        STYLES,
        RE_HAN,
        stripCodeAndUrls,
        analyzeLanguage,
        isMostlyNonChinese,
        countHan,
        reasoningFragments,
        normalizeTranslation,
        isValidTranslation,
        attemptError,
        resolveFetchImpl,
        requestJson,
        translateViaHost,
        enqueueTranslation,
        fetchSettings,
        postSettings,
        delay,
        verifySaveApplied,
        saveSettingsWithRecovery,
        ReasoningTranslation,
        makeT,
        describeSettingsError,
        settingsNoticeText,
        makeMarkdownLabels,
        resolveReasoningView,
        renderReasoningContent,
        installStyles,
        LocalReasoningBody,
        LocalReasoningBodyInner,
        /* settings pure helpers */
        routeKindOf,
        normalizeRoute,
        normalizeSettingsConfig,
        configToDraft,
        normalizeAvailable,
        normalizeCapabilities,
        capabilityWarnings,
        capabilityWarningKey,
        canSaveSettings,
        canAddDshRoutes,
        canEnableWebAssist,
        makeLocalRoute,
        makeDshRoute,
        appendRoute,
        moveRoute,
        removeRoute,
        routeIdentity,
        findRouteIndex,
        serializeRoutes,
        serializeSettingsPayload,
        settingsEqual,
        settingsApplied,
        validateSettingsDraft,
        routeDisplayLabel,
        routeDisplayMeta,
        resolveLocalSelection,
        resolveDshSelection,
        normalizeSettingsResponse,
        settingsErrorCode,
        settingsErrorDetail,
        SettingsPage,
      },
      enumerable: false,
      configurable: false,
      writable: false,
    });
    return moduleExports;
  },
});
