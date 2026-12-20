"use strict";

/*
 * Pure-logic tests for the browser half of dsh-cn-reason-local.
 *
 * These tests do NOT need a browser, React renderer, or running Host:
 *   - client.js is evaluated in the current Node realm with a mocked
 *     `window.__ModuleLoader__.load` so we exercise the real browser module
 *     contract and the real factory.
 *   - React is a tiny stub; the components are not rendered (hooks are only
 *     referenced, never invoked). Their state machine is covered through the
 *     exported ReasoningTranslation controller.
 *   - The Host route is mocked through a capture fetch; no network is used.
 *
 * Run (Node 20+; DSH's bundled Node is fine):
 *   node --test client/test/client-core.test.cjs
 */

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const CLIENT_PATH = path.join(__dirname, "..", "client.js");
const CLIENT_SOURCE = fs.readFileSync(CLIENT_PATH, "utf8");

/* -------------------------------------------------------------------------
 * Load the real browser bundle with a mocked module loader.
 * ------------------------------------------------------------------------- */

/**
 * Active hooks implementation for the tiny test renderer. When null, calling a
 * hook throws (which proves the factory did not render anything on load).
 */
const hookRuntime = { current: null };

function reactHook(name, args) {
  if (hookRuntime.current === null) {
    throw new Error("React." + name + " is only available inside a real renderer");
  }
  return hookRuntime.current[name](...args);
}

function loadClient() {
  const required = [];
  let fetchCallsDuringLoad = 0;
  const originalFetch = globalThis.fetch;
  const originalWindow = Object.prototype.hasOwnProperty.call(globalThis, "window")
    ? globalThis.window
    : undefined;
  let registration = null;
  let moduleExports = null;

  const ReactStub = {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
    useState(...args) {
      return reactHook("useState", args);
    },
    useMemo(...args) {
      return reactHook("useMemo", args);
    },
    useRef(...args) {
      return reactHook("useRef", args);
    },
    useEffect(...args) {
      return reactHook("useEffect", args);
    },
  };

  // Any fetch during module load or factory execution is a bug.
  globalThis.fetch = function unexpectedFetch() {
    fetchCallsDuringLoad += 1;
    throw new Error("unexpected fetch while loading the client module");
  };
  try {
    globalThis.window = {
      __ModuleLoader__: {
        load(entry) {
          registration = entry;
        },
      },
    };
    vm.runInThisContext(CLIENT_SOURCE, { filename: CLIENT_PATH });
    assert.ok(registration, "window.__ModuleLoader__.load must be called");
    moduleExports = registration.factory((id) => {
      required.push(id);
      if (id === "react") return ReactStub;
      throw new Error("unexpected require(" + JSON.stringify(id) + ")");
    });
  } finally {
    globalThis.fetch = originalFetch;
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }

  return {
    registration,
    moduleExports,
    internals: moduleExports.__internals,
    required,
    fetchCallsDuringLoad,
    ReactStub,
  };
}

const loaded = loadClient();
const { registration, moduleExports, internals, required, ReactStub } = loaded;

/* -------------------------------------------------------------------------
 * Small async / fetch helpers
 * ------------------------------------------------------------------------- */

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function waitFor(predicate, timeoutMs = 1500) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => (typeof body === "string" ? body : JSON.stringify(body)),
  };
}

function captureFetch(responder) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, init });
    return responder(url, init, calls.length);
  };
  return { fn, calls };
}

function hangingFetch(calls) {
  return (url, init) =>
    new Promise((_resolve, reject) => {
      if (calls) calls.push({ url, init });
      init.signal.addEventListener(
        "abort",
        () => {
          const error = new Error("aborted");
          error.name = "AbortError";
          reject(error);
        },
        { once: true },
      );
    });
}

function controllerHarness(translate, maxTextChars = 1000) {
  const holder = { state: null, snapshots: [] };
  const controller = new internals.ReasoningTranslation({
    maxTextChars,
    translate,
    publish: (next) => {
      holder.state = next;
      holder.snapshots.push(next);
    },
  });
  return { controller, holder };
}

/* =========================================================================
 * 1. Browser-module contract
 * ========================================================================= */

test("browser module: loader id, factory exports, lazy factory, no fetch", () => {
  assert.equal(registration.id, "dsh-cn-reason-local");
  assert.equal(typeof registration.factory, "function");

  // Only the two runtime exports are enumerable; __internals is a test-only hook.
  assert.deepEqual(Object.keys(moduleExports), ["inject", "apply"]);
  assert.deepEqual(moduleExports.inject, ["slots", "locale"]);
  assert.equal(typeof moduleExports.apply, "function");
  assert.equal(typeof internals, "object");

  // The factory only asked for react; no jsx-runtime, no other package.
  assert.deepEqual(required, ["react"]);
  // The factory must not touch the network.
  assert.equal(loaded.fetchCallsDuringLoad, 0);
});

test("browser module: source has no direct model endpoints or auth headers", () => {
  assert.match(CLIENT_SOURCE, /window\.__ModuleLoader__\.load\(\s*\{/);
  assert.doesNotMatch(CLIENT_SOURCE, /(^|\n)\s*import\s/);
  assert.doesNotMatch(CLIENT_SOURCE, /(^|\n)\s*export\s/);
  assert.doesNotMatch(CLIENT_SOURCE, /127\.0\.0\.1|localhost|:11434|:1234|Authorization|Bearer/i);
  // The only network targets are the same-origin Host routes.
  assert.match(CLIENT_SOURCE, /\/cn-reason-local\/translate/);
  assert.match(CLIENT_SOURCE, /\/cn-reason-local\/settings/);
  assert.doesNotMatch(CLIENT_SOURCE, /https?:\/\/(?!example\.invalid)/);
});

test("configuration constants are centralised and match the Host contract", () => {
  assert.equal(internals.PACKAGE_ID, "dsh-cn-reason-local");
  assert.equal(internals.SLOT_NAME, "conversation.chat.reasoning.body");
  assert.equal(internals.CONTENT_FACTORY, "conversation.chat.reasoning.content");
  assert.equal(internals.SLOT_PRIORITY, 50);
  assert.ok(internals.SLOT_PRIORITY < 100, "must replace the official priority-100 entry");
  assert.equal(internals.TRANSLATE_ENDPOINT, "/cn-reason-local/translate");
  assert.equal(internals.SETTINGS_ENDPOINT, "/cn-reason-local/settings");
  assert.equal(internals.SETTINGS_PAGE_SLOT, "plugins.bundle.config");
  assert.equal(internals.SETTINGS_PAGE_KEY, "dsh-cn-reason-local");
  assert.equal(internals.TARGET_LANGUAGE, "zh-CN");
  assert.equal(internals.CLIENT_REQUEST_TIMEOUT_MS, 90000);
  assert.equal(internals.SETTINGS_REQUEST_TIMEOUT_MS, 15000);
  assert.equal(internals.SETTINGS_VERIFY_TIMEOUT_MS, 5000);
  assert.deepEqual(internals.SETTINGS_VERIFY_DELAYS_MS, [0, 300, 900, 1800]);
  assert.ok(internals.MAX_TEXT_CHARS > 0 && internals.MAX_TEXT_CHARS <= 12000);
  assert.equal(internals.LOCALE_NS, "dshCnReasonLocal");
});

/* =========================================================================
 * 2. Language detection
 * ========================================================================= */

test("language detection: English is translated, Chinese is not", () => {
  assert.equal(internals.isMostlyNonChinese("Let me check the current implementation."), true);
  assert.equal(internals.isMostlyNonChinese("The user wants a concise summary of the repository."), true);
  assert.equal(internals.isMostlyNonChinese("我需要检查 parseArgs 和 readFile 的实现，然后修复失败的测试。"), false);
  assert.equal(internals.isMostlyNonChinese("你好，世界。"), false);
  assert.equal(internals.isMostlyNonChinese("check `parseArgs` and `readFile` first"), true);
});

test("language detection: code, URLs and math do not dominate the decision", () => {
  assert.equal(internals.isMostlyNonChinese("```js\nconst answer = 42;\nconsole.log(answer);\n```"), false);
  const codeWithChinese = "先看这段代码：\n\n```js\nfunction parseArgs(input) { return input; }\n```\n\n然后再继续。";
  assert.equal(internals.isMostlyNonChinese(codeWithChinese), false);
  // URLs themselves are stripped; two bare URLs are not prose.
  assert.equal(internals.isMostlyNonChinese("https://example.com/some/long/path https://example.org/"), false);
  // Prose around URLs still counts.
  assert.equal(internals.isMostlyNonChinese("See https://example.com/a and https://example.org/b for details."), true);
  assert.equal(internals.isMostlyNonChinese("$$ \\alpha + \\beta = \\gamma $$"), false);
  assert.equal(internals.isMostlyNonChinese("检查 `parseArgs` 函数的返回值，并修复 `readFile` 的错误处理。"), false);
});

test("language detection: short fragments and other scripts", () => {
  // Minimum foreign units: "OK" is skipped, a two-word heading is translated.
  assert.equal(internals.isMostlyNonChinese("OK"), false);
  assert.equal(internals.isMostlyNonChinese("Next steps"), true);
  assert.equal(internals.isMostlyNonChinese(""), false);
  assert.equal(internals.isMostlyNonChinese("42 ---- ?!"), false);
  // Japanese / Korean / Russian are non-Chinese.
  assert.equal(internals.isMostlyNonChinese("ユーザーはこの実装を確認する必要があります。"), true);
  assert.equal(internals.isMostlyNonChinese("이 구현을 확인해야 합니다."), true);
  assert.equal(internals.isMostlyNonChinese("Нужно проверить реализацию и исправить тест."), true);
  // A Chinese sentence quoting a short Japanese phrase stays Chinese-dominant.
  assert.equal(internals.isMostlyNonChinese("中文里引用「ありがとう」这个词，只是举个例子。"), false);
});

test("language detection: mixed Chinese/English is decided by the majority", () => {
  assert.equal(
    internals.isMostlyNonChinese("I should explain the 中文 concept, then fix the code and rerun the tests."),
    true,
  );
  assert.equal(
    internals.isMostlyNonChinese("我觉得这个 approach 整体上可行，但需要先验证几个关键假设。"),
    false,
  );
  assert.equal(internals.isMostlyNonChinese("这个方案 overall 看起来不错，不过还得再检查一下边界情况。"), false);
});

/* =========================================================================
 * 3. Fragmenting (MIT-derived)
 * ========================================================================= */

test("fragments: blank-line paragraphs keep exact whitespace and completion state", () => {
  const text = "First paragraph.\n\nSecond paragraph.";
  const done = internals.reasoningFragments(text, false, 1000);
  assert.equal(done.length, 2);
  assert.deepEqual(done[0], { text: "First paragraph.", suffix: "\n\n", complete: true });
  assert.deepEqual(done[1], { text: "Second paragraph.", suffix: "", complete: true });
  assert.equal(done.map((f) => f.text + f.suffix).join(""), text);

  const running = internals.reasoningFragments(text, true, 1000);
  assert.equal(running[0].complete, true);
  assert.equal(running[1].complete, false);
  assert.equal(running.map((f) => f.text + f.suffix).join(""), text);
});

test("fragments: long paragraphs split on whitespace without changing the source", () => {
  const text = "word ".repeat(40).trim();
  const fragments = internals.reasoningFragments(text, false, 25);
  assert.ok(fragments.length > 1);
  for (const fragment of fragments) {
    assert.ok(fragment.text.length <= 25, "fragment over the limit: " + fragment.text.length);
    assert.equal(fragment.complete, true);
  }
  assert.equal(fragments.map((f) => f.text + f.suffix).join(""), text);
});

test("fragments: surrogate pairs are never split and the tail stays incomplete", () => {
  const emojis = "😀".repeat(10);
  const fragments = internals.reasoningFragments(emojis, true, 3);
  assert.ok(fragments.length > 1);
  for (const fragment of fragments) {
    assert.doesNotMatch(fragment.text, /[\uD800-\uDBFF]$/, "dangling high surrogate");
    assert.doesNotMatch(fragment.text, /^[\uDC00-\uDFFF]/, "dangling low surrogate");
  }
  assert.equal(fragments.map((f) => f.text + f.suffix).join(""), emojis);
  // Only the final tail is incomplete; request-sized prefixes are complete even while streaming.
  assert.ok(fragments.slice(0, -1).every((f) => f.complete));
  assert.equal(fragments[fragments.length - 1].complete, false);
});

test("fragments: CRLF, multiple blank lines and leading newlines are preserved", () => {
  const text = "\n\nAlpha.\r\n\r\n\r\nBeta.\r\nGamma.";
  const fragments = internals.reasoningFragments(text, false, 1000);
  assert.equal(fragments.map((f) => f.text + f.suffix).join(""), text);
  assert.equal(fragments[0].text, "");
  assert.ok(fragments.some((f) => f.text === "Alpha."));
  assert.ok(fragments.some((f) => f.text === "Beta.\r\nGamma."));
});

/* =========================================================================
 * 4. Result normalisation and validation
 * ========================================================================= */

test("normalizeTranslation strips fences, think blocks and label prefixes", () => {
  assert.equal(internals.normalizeTranslation("```\n译文：让我检查一下。\n```"), "让我检查一下。");
  assert.equal(internals.normalizeTranslation("Translation: Check the code."), "Check the code.");
  assert.equal(internals.normalizeTranslation("<think>hidden</think>\n让我检查一下。"), "让我检查一下。");
  assert.equal(internals.normalizeTranslation("  你好  \r\n"), "你好");
  // A translation that legitimately contains a code block is not unwrapped.
  const markdown = "先看下面：\n```js\nconst a = 1;\n```";
  assert.equal(internals.normalizeTranslation(markdown), markdown);
});

test("isValidTranslation rejects empty, echoes, and non-Chinese results", () => {
  assert.equal(internals.isValidTranslation("Let me check.", "让我检查一下。"), true);
  assert.equal(internals.isValidTranslation("Let me check.", "Let me check."), false);
  assert.equal(internals.isValidTranslation("Let me check.", ""), false);
  assert.equal(internals.isValidTranslation("Let me check.", "   "), false);
  assert.equal(internals.isValidTranslation("Let me check.", "Let me check. 好"), false);
  assert.equal(internals.isValidTranslation("日本語の文章です", "这是一段日文。"), true);
  assert.equal(internals.isValidTranslation("检查 parseArgs 的实现", "检查 parseArgs 的实现"), false);
  assert.equal(internals.isValidTranslation("检查 parseArgs 的实现", "检查该实现"), true);
});

/* =========================================================================
 * 5. Same-origin Host transport
 * ========================================================================= */

test("translateViaHost: one same-origin POST and success mapping", async () => {
  const { fn, calls } = captureFetch(() =>
    jsonResponse(200, {
      ok: true,
      text: "让我检查一下当前实现。",
      provider: "ollama",
      model: "qwen3.5:0.8b",
      elapsedMs: 1234,
    }),
  );

  const result = await internals.translateViaHost("Let me check the current implementation.", undefined, {
    fetchImpl: fn,
  });

  assert.equal(calls.length, 1, "exactly one request per fragment");
  const { url, init } = calls[0];
  assert.equal(url, "/cn-reason-local/translate");
  assert.ok(url.startsWith("/"), "the route must stay a same-origin relative URL");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error", "never follow a redirect to another origin");
  assert.deepEqual(init.headers, { "Content-Type": "application/json" });
  assert.equal(init.headers.Authorization, undefined);
  assert.equal(init.headers.authorization, undefined);
  assert.ok(init.signal, "an AbortSignal is forwarded to fetch");
  assert.deepEqual(JSON.parse(init.body), {
    text: "Let me check the current implementation.",
    targetLanguage: "zh-CN",
  });
  assert.deepEqual(result, {
    text: "让我检查一下当前实现。",
    provider: "ollama",
    model: "qwen3.5:0.8b",
    elapsedMs: 1234,
  });
});

test("translateViaHost: optional sessionId is forwarded for account-backed web search only", async () => {
  const { fn, calls } = captureFetch(() =>
    jsonResponse(200, {
      ok: true,
      text: "服务器启动失败。",
      provider: "deepseek-account",
      model: "deepseek-v4-flash",
      elapsedMs: 321,
    }),
  );
  await internals.translateViaHost("The server failed to start.", undefined, {
    fetchImpl: fn,
    sessionId: "  session-live-1  ",
  });
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    text: "The server failed to start.",
    targetLanguage: "zh-CN",
    sessionId: "session-live-1",
  });

  const plain = captureFetch(() =>
    jsonResponse(200, {
      ok: true,
      text: "服务器启动失败。",
      provider: "ollama",
      model: "qwen3.5:0.8b",
      elapsedMs: 211,
    }),
  );
  await internals.translateViaHost("The server failed to start.", undefined, {
    fetchImpl: plain.fn,
    sessionId: "   ",
  });
  assert.equal(Object.hasOwn(JSON.parse(plain.calls[0].init.body), "sessionId"), false);
});

test("translateViaHost: 502 TRANSLATION_FAILED is surfaced and never retried automatically", async () => {
  const { fn, calls } = captureFetch(() => jsonResponse(502, { ok: false, error: "TRANSLATION_FAILED" }));
  await assert.rejects(
    () => internals.translateViaHost("Let me check the implementation.", undefined, { fetchImpl: fn }),
    (error) => {
      assert.equal(error.code, "TRANSLATION_FAILED");
      return true;
    },
  );
  assert.equal(calls.length, 1, "the client must not try other routes; fallback belongs to the Host");
});

test("translateViaHost: Host error codes and malformed responses become typed failures", async () => {
  const cases = [
    { status: 413, body: { ok: false, error: "TEXT_TOO_LONG", maxTextChars: 12000 }, code: "TEXT_TOO_LONG" },
    { status: 400, body: { ok: false, error: "BAD_REQUEST" }, code: "BAD_REQUEST" },
    { status: 415, body: { ok: false, error: "UNSUPPORTED_MEDIA_TYPE" }, code: "UNSUPPORTED_MEDIA_TYPE" },
    { status: 401, body: "", code: "http-401" },
    { status: 403, body: "", code: "http-403" },
    { status: 500, body: "not json", code: "http-500" },
    { status: 200, body: { ok: false, error: "TRANSLATION_FAILED" }, code: "TRANSLATION_FAILED" },
  ];
  for (const item of cases) {
    const { fn, calls } = captureFetch(() => jsonResponse(item.status, item.body));
    await assert.rejects(
      () => internals.translateViaHost("Let me check the implementation.", undefined, { fetchImpl: fn }),
      (error) => {
        assert.equal(error.code, item.code, "status " + item.status);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  }
});

test("translateViaHost: unusable Host output is rejected (echo, empty, non-Chinese)", async () => {
  const badOutputs = [
    { ok: true, text: "", provider: "ollama", model: "qwen3.5:0.8b", elapsedMs: 1 },
    { ok: true, text: "Let me check the implementation.", provider: "ollama", model: "qwen3.5:0.8b", elapsedMs: 1 },
    { ok: true, text: "Let me check the implementation. 好", provider: "ollama", model: "qwen3.5:0.8b", elapsedMs: 1 },
    { ok: true, provider: "ollama", model: "qwen3.5:0.8b", elapsedMs: 1 },
  ];
  for (const body of badOutputs) {
    const { fn } = captureFetch(() => jsonResponse(200, body));
    await assert.rejects(
      () => internals.translateViaHost("Let me check the implementation.", undefined, { fetchImpl: fn }),
      (error) => {
        assert.equal(error.code, "invalid-output");
        return true;
      },
    );
  }
});

test("translateViaHost: network errors, timeout, pre-abort and in-flight abort", async () => {
  // network error
  await assert.rejects(
    () =>
      internals.translateViaHost("Let me check the implementation.", undefined, {
        fetchImpl: async () => {
          throw new TypeError("Failed to fetch");
        },
      }),
    (error) => {
      assert.equal(error.code, "network");
      return true;
    },
  );

  // timeout: short safety timeout, mock fetch aborts with the signal
  const timeoutCalls = [];
  const started = Date.now();
  await assert.rejects(
    () =>
      internals.translateViaHost("Let me check the implementation.", undefined, {
        fetchImpl: hangingFetch(timeoutCalls),
        timeoutMs: 30,
      }),
    (error) => {
      assert.equal(error.code, "timeout");
      return true;
    },
  );
  const elapsed = Date.now() - started;
  assert.equal(timeoutCalls.length, 1);
  assert.ok(elapsed >= 20 && elapsed < 1000, "timeout took " + elapsed + "ms");
  assert.equal(timeoutCalls[0].init.signal.aborted, true, "the child request was aborted");

  // pre-aborted signal: no fetch at all
  const preAbort = new AbortController();
  preAbort.abort();
  let called = false;
  await assert.rejects(
    () =>
      internals.translateViaHost("Let me check the implementation.", preAbort.signal, {
        fetchImpl: async () => {
          called = true;
          return jsonResponse(200, { ok: true, text: "让我检查一下。" });
        },
      }),
    (error) => {
      assert.equal(error.code, "aborted");
      return true;
    },
  );
  assert.equal(called, false);

  // in-flight abort
  const inFlight = new AbortController();
  const inFlightCalls = [];
  const pending = internals.translateViaHost("Let me check the implementation.", inFlight.signal, {
    fetchImpl: hangingFetch(inFlightCalls),
    timeoutMs: 5000,
  });
  await waitFor(() => inFlightCalls.length === 1);
  inFlight.abort();
  await assert.rejects(
    () => pending,
    (error) => {
      assert.equal(error.code, "aborted");
      return true;
    },
  );
  assert.equal(inFlightCalls[0].init.signal.aborted, true);
});

/* =========================================================================
 * 6. ReasoningTranslation controller
 * ========================================================================= */

test("controller: translates only non-Chinese paragraphs, preserving whitespace", async () => {
  const calls = [];
  const translate = async (source) => {
    calls.push(source);
    return { text: "【" + source + "】", provider: "test", model: "mock", elapsedMs: 1 };
  };
  const { controller, holder } = controllerHarness(translate);
  const text = "Let me check the code.\n\n我需要检查代码。\n\nThen fix the failing test.";
  controller.update(text, false);

  await waitFor(() => holder.state.pending === false && calls.length === 2);
  assert.deepEqual(calls, ["Let me check the code.", "Then fix the failing test."]);
  assert.equal(
    holder.state.text,
    "【Let me check the code.】\n\n我需要检查代码。\n\n【Then fix the failing test.】",
  );
  assert.equal(holder.state.failed, false);
  assert.equal(holder.state.provider, "test");
  assert.equal(holder.state.model, "mock");
});

test("controller: a fully Chinese reasoning block triggers no request at all", async () => {
  const calls = [];
  const { controller, holder } = controllerHarness(async (source) => {
    calls.push(source);
    return { text: "x" };
  });
  const text = "我需要检查实现。\n\n然后修复测试。";
  controller.update(text, false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(calls, []);
  assert.equal(holder.state.text, text);
  assert.equal(holder.state.pending, false);
  assert.equal(holder.state.failed, false);
});

test("controller: streaming tail is never translated until it completes", async () => {
  const calls = [];
  const translate = async (source) => {
    calls.push(source);
    return { text: "【" + source + "】", provider: "test", model: "mock", elapsedMs: 1 };
  };
  const { controller, holder } = controllerHarness(translate);

  // Only an incomplete tail: no request, original shown.
  controller.update("Let me check the file.", true);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.deepEqual(calls, []);
  assert.equal(holder.state.text, "Let me check the file.");
  assert.equal(holder.state.pending, false);

  // First paragraph is now followed by a blank line, so it is complete; the tail stays original.
  controller.update("Let me check the file.\n\nNow fix", true);
  await waitFor(() => holder.state.pending === false && calls.length === 1);
  assert.deepEqual(calls, ["Let me check the file."]);
  assert.equal(holder.state.text, "【Let me check the file.】\n\nNow fix");

  // Stream ends: the tail becomes complete and is translated.
  controller.update("Let me check the file.\n\nNow fix the bug.", false);
  await waitFor(() => holder.state.pending === false && calls.length === 2);
  assert.deepEqual(calls, ["Let me check the file.", "Now fix the bug."]);
  assert.equal(holder.state.text, "【Let me check the file.】\n\n【Now fix the bug.】");
});

test("controller: a failed fragment keeps its original and does not stop later fragments; retry is manual", async () => {
  const calls = [];
  let failSecond = true;
  const translate = async (source) => {
    calls.push(source);
    if (source === "Second paragraph." && failSecond) {
      failSecond = false;
      const error = new Error("host failed");
      error.code = "TRANSLATION_FAILED";
      throw error;
    }
    return { text: "【" + source + "】", provider: "test", model: "mock", elapsedMs: 1 };
  };
  const { controller, holder } = controllerHarness(translate);
  const text = "First paragraph.\n\nSecond paragraph.\n\nThird paragraph.";
  controller.update(text, false);

  await waitFor(() => calls.length === 3 && holder.state.pending === false);
  assert.deepEqual(calls, ["First paragraph.", "Second paragraph.", "Third paragraph."]);
  assert.equal(holder.state.failed, true);
  assert.equal(holder.state.errorCode, "TRANSLATION_FAILED");
  // Only the failed fragment stays in English; already translated and later fragments stay translated.
  assert.equal(
    holder.state.text,
    "【First paragraph.】\n\nSecond paragraph.\n\n【Third paragraph.】",
  );
  assert.equal(holder.state.provider, "test");

  // Newly completed text is still translated while the failed fragment remains retryable.
  controller.update(text + "\n\nFourth paragraph.", false);
  await waitFor(() => calls.length === 4 && holder.state.pending === false);
  assert.equal(holder.state.failed, true);
  assert.equal(
    holder.state.text,
    "【First paragraph.】\n\nSecond paragraph.\n\n【Third paragraph.】\n\n【Fourth paragraph.】",
  );
  // No automatic retry of the failed fragment happened during that update.
  assert.deepEqual(calls, [
    "First paragraph.",
    "Second paragraph.",
    "Third paragraph.",
    "Fourth paragraph.",
  ]);

  // Explicit retry re-requests only the still-missing (failed) fragment.
  const snapshotsBeforeRetry = holder.snapshots.length;
  controller.retry();
  await waitFor(() => holder.state.failed === false && holder.state.pending === false && calls.length === 5);
  assert.deepEqual(calls, [
    "First paragraph.",
    "Second paragraph.",
    "Third paragraph.",
    "Fourth paragraph.",
    "Second paragraph.",
  ]);
  assert.equal(
    holder.state.text,
    "【First paragraph.】\n\n【Second paragraph.】\n\n【Third paragraph.】\n\n【Fourth paragraph.】",
  );
  assert.ok(holder.snapshots.length > snapshotsBeforeRetry);
  assert.equal(holder.state.errorCode, null);
});

test("controller: a failure clears when the failed fragment no longer exists in the text", async () => {
  let calls = 0;
  const translate = async () => {
    calls += 1;
    const error = new Error("host failed");
    error.code = "TRANSLATION_FAILED";
    throw error;
  };
  const { controller, holder } = controllerHarness(translate);
  controller.update("Let me think.", false);
  await waitFor(() => holder.state.failed === true);
  assert.equal(calls, 1);
  // The text changes so the failed English fragment is no longer present.
  controller.update("我需要想一下。", false);
  assert.equal(holder.state.failed, false);
  assert.equal(holder.state.errorCode, null);
  await new Promise((resolve) => setTimeout(resolve, 15));
  assert.equal(holder.state.failed, false);
  assert.equal(holder.state.pending, false);
  assert.equal(calls, 1);
});

test("controller: requests are serialised; new completed fragments wait for the in-flight one", async () => {
  const pending = [];
  let active = 0;
  let maxActive = 0;
  const translate = (source) => {
    const next = deferred();
    pending.push({ source, next });
    active += 1;
    maxActive = Math.max(maxActive, active);
    return next.promise.finally(() => {
      active -= 1;
    });
  };
  const { controller, holder } = controllerHarness(translate);
  controller.update("First paragraph.\n\nSecond paragraph.", false);
  await waitFor(() => pending.length === 1);
  assert.equal(pending[0].source, "First paragraph.");
  assert.equal(maxActive, 1);

  // More text arrives while the first request is still in flight.
  controller.update("First paragraph.\n\nSecond paragraph.\n\nThird paragraph.", false);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pending.length, 1, "a second request must not start while one is in flight");
  assert.equal(maxActive, 1);

  pending[0].next.resolve({ text: "译一" });
  await waitFor(() => pending.length === 2);
  assert.equal(pending[1].source, "Second paragraph.");
  pending[1].next.resolve({ text: "译二" });
  await waitFor(() => pending.length === 3);
  assert.equal(pending[2].source, "Third paragraph.");
  pending[2].next.resolve({ text: "译三" });
  await waitFor(() => holder.state.pending === false && holder.state.text.includes("译三"));

  assert.equal(maxActive, 1);
  assert.equal(holder.state.text, "译一\n\n译二\n\n译三");
});

test("controller: dispose aborts the in-flight request and suppresses later publications", async () => {
  const pending = [];
  let capturedSignal = null;
  const translate = (source, signal) => {
    capturedSignal = signal;
    const next = deferred();
    pending.push({ source, next });
    return next.promise;
  };
  const { controller, holder } = controllerHarness(translate);
  controller.update("Let me think about it.", false);
  await waitFor(() => pending.length === 1);
  assert.equal(holder.state.pending, true);
  const publishesBeforeDispose = holder.snapshots.length;

  controller.dispose();
  assert.equal(capturedSignal.aborted, true);
  assert.equal(controller.isDisposed(), true);

  pending[0].next.resolve({ text: "让我想一想。" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(holder.snapshots.length, publishesBeforeDispose, "no publish after dispose");

  // A rejected in-flight request after dispose must not mark the controller failed.
  const second = controllerHarness(translate);
  second.controller.update("Let me think again.", false);
  await waitFor(() => pending.length === 2);
  second.controller.dispose();
  pending[1].next.reject(new Error("aborted"));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(second.holder.state.failed === true, false);
});

test("translation queue: requests from multiple reasoning bodies run one at a time and failures do not block", async () => {
  let active = 0;
  let maxActive = 0;
  const order = [];
  const first = internals.enqueueTranslation(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("first");
    await new Promise((resolve) => setTimeout(resolve, 20));
    active -= 1;
    throw new Error("first failed");
  });
  const second = internals.enqueueTranslation(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("second");
    active -= 1;
    return "ok";
  });

  await assert.rejects(first, /first failed/);
  assert.equal(await second, "ok");
  assert.equal(maxActive, 1, "only one translation request may be in flight");
  assert.deepEqual(order, ["first", "second"]);
});

/* =========================================================================
 * 7. End-to-end (Host mocked): controller + Host transport together
 * ========================================================================= */

test("integration: one failed fragment does not stop the rest; 502 is not auto-retried; retry is manual", async () => {
  const texts = ["Let me check the code.", "Then fix the failing test.", "Finally update the docs."];
  const translations = {
    "Let me check the code.": "让我检查一下代码。",
    "Then fix the failing test.": "然后修复失败的测试。",
    "Finally update the docs.": "最后更新文档。",
  };
  let failIndex = 1;
  const { fn, calls } = captureFetch((url, init) => {
    const body = JSON.parse(init.body);
    const index = texts.indexOf(body.text);
    if (index === failIndex) return jsonResponse(502, { ok: false, error: "TRANSLATION_FAILED" });
    return jsonResponse(200, {
      ok: true,
      text: translations[body.text],
      provider: "ollama",
      model: "qwen3.5:0.8b",
      elapsedMs: 42,
    });
  });

  const { controller, holder } = controllerHarness((source, signal) =>
    internals.translateViaHost(source, signal, { fetchImpl: fn }),
  );
  controller.update(texts.join("\n\n"), false);

  await waitFor(() => holder.state.failed === true && holder.state.pending === false && calls.length === 3);
  assert.equal(calls.length, 3);
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      "/cn-reason-local/translate",
      "/cn-reason-local/translate",
      "/cn-reason-local/translate",
    ],
  );
  assert.equal(holder.state.errorCode, "TRANSLATION_FAILED");
  // First and third fragments are translated; only the failed second fragment keeps its original.
  assert.equal(
    holder.state.text,
    "让我检查一下代码。\n\nThen fix the failing test.\n\n最后更新文档。",
  );
  assert.equal(holder.state.provider, "ollama");
  assert.equal(holder.state.model, "qwen3.5:0.8b");

  // No automatic retry after the failure.
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(calls.length, 3);

  // User clicks retry: the Host is healthy again; only the failed fragment is requested.
  failIndex = -1;
  controller.retry();
  await waitFor(() => holder.state.failed === false && holder.state.pending === false && calls.length === 4);
  assert.equal(calls.length, 4);
  assert.equal(JSON.parse(calls[3].init.body).text, "Then fix the failing test.");
  assert.equal(holder.state.text, "让我检查一下代码。\n\n然后修复失败的测试。\n\n最后更新文档。");
  assert.equal(holder.state.provider, "ollama");
  assert.equal(holder.state.model, "qwen3.5:0.8b");
});

/* =========================================================================
 * 8. Locale fallback and UI helpers
 * ========================================================================= */

test("locale: t injection is used, with Chinese fallback when unavailable or broken", () => {
  const fallback = internals.makeT(undefined);
  assert.equal(fallback("original"), "查看原文");
  assert.equal(fallback("translation"), "查看译文");
  assert.equal(fallback("retry"), "重试");
  assert.equal(fallback("unknown.key"), "unknown.key");

  const english = internals.makeT((key) => ({ original: "View original", retry: "Retry" })[key] || key);
  assert.equal(english("original"), "View original");
  assert.equal(english("retry"), "Retry");
  // Missing key: the real t returns the key, so makeT falls back to Chinese.
  assert.equal(english("translation"), "查看译文");

  const broken = internals.makeT(() => {
    throw new Error("locale unavailable");
  });
  assert.equal(broken("failed"), "有片段未能翻译，已保留原文");

  // EN and ZH dictionaries must stay in sync.
  assert.deepEqual(Object.keys(internals.TEXT_EN).sort(), Object.keys(internals.TEXT_ZH).sort());
});

test("view selection: translated by default, original on toggle, partial failure keeps translated fragments", () => {
  const original = "Let me check the code.";
  const readyState = {
    text: "让我检查一下代码。",
    pending: false,
    failed: false,
    errorCode: null,
    provider: "ollama",
    model: "qwen3.5:0.8b",
    elapsedMs: 12,
  };

  const ready = internals.resolveReasoningView(original, readyState, false);
  assert.equal(ready.displayText, "让我检查一下代码。");
  assert.equal(ready.showOriginalView, false);
  assert.equal(ready.stateName, "ready");
  assert.equal(ready.failed, false);
  assert.equal(ready.pending, false);
  assert.equal(ready.providerNote, "ollama · qwen3.5:0.8b");

  const toggled = internals.resolveReasoningView(original, readyState, true);
  assert.equal(toggled.displayText, original);
  assert.equal(toggled.showOriginalView, true);
  assert.equal(toggled.stateName, "ready");

  const pending = internals.resolveReasoningView(original, { ...readyState, pending: true }, false);
  assert.equal(pending.stateName, "pending");

  const failed = internals.resolveReasoningView(
    original,
    {
      text: "部分译文",
      pending: false,
      failed: true,
      errorCode: "TRANSLATION_FAILED",
      provider: "ollama",
      model: "qwen3.5:0.8b",
    },
    false,
  );
  assert.equal(failed.displayText, "部分译文", "successful fragments stay translated on failure");
  assert.equal(failed.showOriginalView, false);
  assert.equal(failed.stateName, "failed");
  assert.equal(failed.providerNote, "ollama · qwen3.5:0.8b");

  const failedEmpty = internals.resolveReasoningView(
    original,
    { text: original, pending: false, failed: true, errorCode: "TRANSLATION_FAILED", provider: null, model: null },
    false,
  );
  assert.equal(failedEmpty.displayText, original);
  assert.equal(failedEmpty.showOriginalView, false);
  assert.equal(failedEmpty.providerNote, "");

  // The user can still switch to the complete original after a partial failure.
  const failedToggled = internals.resolveReasoningView(
    original,
    { text: "部分译文", pending: false, failed: true },
    true,
  );
  assert.equal(failedToggled.showOriginalView, true);
  assert.equal(failedToggled.displayText, original);
});

test("markdown labels and Factory reuse", () => {
  const tr = internals.makeT(undefined);
  const labels = internals.makeMarkdownLabels(tr);
  assert.deepEqual(labels, {
    code: {
      copyLabel: "复制",
      copiedLabel: "已复制",
      toolbarLabels: { codeLabel: "代码块", wrapLabel: "自动换行", unwrapLabel: "不换行" },
    },
    footnotes: "脚注",
  });

  const calls = [];
  const renderFactorySlot = (name, props) => {
    calls.push({ name, props });
    return { renderedFactory: name, props };
  };
  const result = internals.renderReasoningContent(renderFactorySlot, {
    text: "显示文本",
    running: true,
    labels,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].name, "conversation.chat.reasoning.content");
  assert.equal(calls[0].props.text, "显示文本");
  assert.equal(calls[0].props.running, true);
  assert.equal(calls[0].props.labels, labels);
  assert.equal(result.renderedFactory, "conversation.chat.reasoning.content");

  // Crash safety net: missing/throwing Factory renders plain text instead of losing the original.
  const fallback = internals.renderReasoningContent(undefined, {
    text: "原文",
    running: false,
    labels,
  });
  assert.equal(fallback.type, "div");
  assert.equal(fallback.props.className, "dsh-cn-reason-plain");
  assert.deepEqual(fallback.children, ["原文"]);

  const throwing = internals.renderReasoningContent(
    () => {
      throw new Error("factory missing");
    },
    { text: "原文", running: false, labels },
  );
  assert.equal(throwing.props.className, "dsh-cn-reason-plain");
});

test("components are defined and do not render during factory evaluation", () => {
  assert.equal(typeof internals.LocalReasoningBody, "function");
  assert.equal(typeof internals.LocalReasoningBodyInner, "function");
  assert.equal(typeof internals.SettingsPage, "function");
  // React stub hooks would throw if the factory had rendered anything.
  assert.equal(typeof ReactStub.createElement, "function");
});

/* =========================================================================
 * 9. apply(ctx) wiring
 * ========================================================================= */

test("apply registers locale, styles and a priority-50 slot entry; no network or DOM needed", () => {
  const effects = [];
  const localeRegistrations = [];
  const slotInjections = [];
  const slotRegistrations = [];
  const ctx = {
    effect(fn, label) {
      const dispose = fn();
      effects.push({ label, dispose });
      return dispose;
    },
    locale: {
      register(namespace, dictionary) {
        localeRegistrations.push({ namespace, dictionary });
        return () => {};
      },
    },
    slots: {
      inject(name, callback) {
        const result = callback();
        slotInjections.push({ name, result });
        return result;
      },
      register(options, component) {
        slotRegistrations.push({ options, component });
        return () => {};
      },
    },
  };

  const originalFetch = globalThis.fetch;
  let unexpectedFetches = 0;
  globalThis.fetch = () => {
    unexpectedFetches += 1;
    throw new Error("apply must not fetch");
  };
  let returned;
  try {
    returned = moduleExports.apply(ctx);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(returned, undefined);
  assert.equal(unexpectedFetches, 0);

  assert.deepEqual(
    effects.map((effect) => effect.label),
    ["dsh-cn-reason-local: locale", "dsh-cn-reason-local: styles"],
  );
  assert.equal(typeof effects[0].dispose, "function");
  assert.equal(typeof effects[1].dispose, "function");

  assert.equal(localeRegistrations.length, 1);
  assert.equal(localeRegistrations[0].namespace, "dshCnReasonLocal");
  assert.equal(localeRegistrations[0].dictionary.en, internals.TEXT_EN);
  assert.equal(localeRegistrations[0].dictionary.zh, internals.TEXT_ZH);

  assert.equal(slotInjections.length, 2);
  assert.deepEqual(
    slotInjections.map((injection) => injection.name),
    ["conversation.chat.reasoning.body", "plugins.bundle.config"],
  );
  assert.equal(slotRegistrations.length, 2);
  const { inject: slotInject, ...slotOptions } = slotRegistrations[0].options;
  assert.deepEqual(slotOptions, {
    name: "conversation.chat.reasoning.body",
    priority: 50,
    locale: "dshCnReasonLocal",
  });
  assert.equal(typeof slotInject, "function", "the reasoning slot binds the current session id");
  assert.deepEqual(slotInject("session-abc"), { sessionId: "session-abc" });
  assert.deepEqual(slotInject(undefined), { sessionId: undefined });
  assert.ok(slotRegistrations[0].options.priority < 100);
  assert.equal(slotRegistrations[0].component, internals.LocalReasoningBody);

  // Bundle settings page: keyed by the npm package name, same locale namespace.
  assert.deepEqual(slotRegistrations[1].options, {
    name: "plugins.bundle.config",
    key: "dsh-cn-reason-local",
    locale: "dshCnReasonLocal",
  });
  assert.equal(slotRegistrations[1].component, internals.SettingsPage);

  // Disposers are safe to call in this environment (no document).
  effects[0].dispose();
  effects[1].dispose();
});

test("installStyles injects one tagged style and removes it on dispose", () => {
  assert.equal(typeof globalThis.document, "undefined", "Node test process should not have a DOM");

  const head = {
    children: [],
    appendChild(node) {
      node.parentNode = head;
      head.children.push(node);
    },
    removeChild(node) {
      node.parentNode = null;
      head.children = head.children.filter((child) => child !== node);
    },
  };
  globalThis.document = {
    head,
    querySelector(selector) {
      if (selector !== 'style[data-plugin-css="dsh-cn-reason-local/styles"]') return null;
      return (
        head.children.find(
          (child) => child.attrs && child.attrs["data-plugin-css"] === "dsh-cn-reason-local/styles",
        ) || null
      );
    },
    createElement(tagName) {
      return {
        tagName,
        attrs: {},
        textContent: "",
        parentNode: null,
        setAttribute(name, value) {
          this.attrs[name] = value;
        },
      };
    },
  };

  try {
    const disposeFirst = internals.installStyles();
    assert.equal(head.children.length, 1, "one style tag is appended");
    const tag = head.children[0];
    assert.equal(tag.tagName, "style");
    assert.equal(tag.attrs["data-plugin"], "dsh-cn-reason-local");
    assert.equal(tag.attrs["data-plugin-css"], "dsh-cn-reason-local/styles");
    assert.match(tag.textContent, /\.dsh-cn-reason-toolbar/);
    assert.match(tag.textContent, /\.dsh-cn-reason-settings\{/);
    assert.match(tag.textContent, /prefers-reduced-motion/);

    // A second installation reuses the existing tag instead of duplicating it.
    const disposeSecond = internals.installStyles();
    assert.equal(head.children.length, 1);
    disposeSecond();
    assert.equal(head.children.length, 1, "the non-owner disposer must not remove the shared tag");

    disposeFirst();
    assert.equal(head.children.length, 0);
    assert.equal(tag.parentNode, null);
  } finally {
    delete globalThis.document;
  }
});

/* =========================================================================
 * 10. Settings: routes, serialization, capabilities (pure logic)
 * ========================================================================= */

function localRoute(overrides) {
  return {
    kind: "local",
    provider: "lmstudio",
    api: "openai",
    baseURL: "http://example.invalid:1234/v1",
    model: "gemma-4-12b-it-qat",
    reasoningEffort: "none",
    timeoutMs: 15000,
    maxTokens: 4096,
    temperature: 0.1,
    numCtx: 8192,
    ...(overrides || {}),
  };
}

function dshRoute(overrides) {
  return { kind: "dsh", provider: "deepseek", model: "deepseek-chat", ...(overrides || {}) };
}

function minimalLocalRoute(overrides) {
  return {
    kind: "local",
    provider: "lmstudio",
    api: "openai",
    baseURL: "http://example.invalid:1234/v1",
    model: "gemma-4-12b-it-qat",
    ...(overrides || {}),
  };
}

function settingsBody(routes, webAssist, overrides) {
  return {
    ok: true,
    config: { routes, webAssist, totalTimeoutMs: 60000 },
    available: { local: [], dsh: [] },
    capabilities: { web: true, llm: true, configEditor: true },
    ...(overrides || {}),
  };
}

test("settings routes: kind detection and normalization preserve optional fields, drop secrets/derived keys", () => {
  assert.equal(internals.routeKindOf({ kind: "local" }), "local");
  assert.equal(internals.routeKindOf({ kind: "dsh" }), "dsh");
  // Legacy local routes without kind are treated as local.
  assert.equal(internals.routeKindOf({ provider: "lmstudio" }), "local");
  assert.equal(internals.routeKindOf({ kind: "other" }), null);
  assert.equal(internals.routeKindOf(null), null);
  assert.equal(internals.routeKindOf("local"), null);

  const local = internals.normalizeRoute({
    kind: "local",
    provider: " lmstudio ",
    api: "openai",
    baseURL: " http://example.invalid/v1 ",
    model: " gemma-4-12b-it-qat ",
    reasoningEffort: "none",
    timeoutMs: 15000,
    maxTokens: 4096,
    temperature: 0.1,
    numCtx: 8192,
    apiKey: "secret-should-not-leak",
    endpoint: "http://example.invalid/v1/chat/completions",
    probeURL: "http://example.invalid/v1/models",
    label: "LM Studio",
    unknownField: "x",
  });
  assert.deepEqual(local, {
    kind: "local",
    provider: "lmstudio",
    api: "openai",
    baseURL: "http://example.invalid/v1",
    model: "gemma-4-12b-it-qat",
    reasoningEffort: "none",
    timeoutMs: 15000,
    maxTokens: 4096,
    temperature: 0.1,
    numCtx: 8192,
  });
  for (const forbidden of ["apiKey", "endpoint", "probeURL", "label", "unknownField"]) {
    assert.equal(forbidden in local, false, forbidden + " must not be kept");
  }

  // DSH routes keep provider/model and their own optional fields only; an empty
  // reasoningEffort is a meaningful value and is preserved.
  const dsh = internals.normalizeRoute({
    kind: "dsh",
    provider: " deepseek ",
    model: " deepseek-chat ",
    reasoningEffort: "",
    timeoutMs: 30000,
    maxTokens: 2048,
    temperature: 0.2,
    numCtx: 8192,
    api: "openai",
    baseURL: "http://example.invalid",
    apiKey: "secret",
  });
  assert.deepEqual(dsh, {
    kind: "dsh",
    provider: "deepseek",
    model: "deepseek-chat",
    reasoningEffort: "",
    timeoutMs: 30000,
    maxTokens: 2048,
    temperature: 0.2,
  });

  // Required fields and types are enforced; optional values of the wrong type are ignored.
  assert.equal(internals.normalizeRoute({ kind: "local", provider: "lmstudio", api: "openai", baseURL: "http://example.invalid" }), null);
  assert.equal(internals.normalizeRoute({ kind: "dsh", provider: "deepseek" }), null);
  assert.equal(internals.normalizeRoute({ kind: "dsh", provider: "", model: "m" }), null);
  assert.equal(internals.normalizeRoute({ kind: "dsh", provider: 7, model: "m" }), null);
  assert.equal(internals.normalizeRoute("nope"), null);
  assert.deepEqual(
    internals.normalizeRoute({ kind: "dsh", provider: "deepseek", model: "m", timeoutMs: "soon", temperature: null, reasoningEffort: 5 }),
    { kind: "dsh", provider: "deepseek", model: "m" },
  );
});

test("settings config: webAssist is strict, totalTimeoutMs optional, invalid routes dropped", () => {
  const config = internals.normalizeSettingsConfig({
    routes: [
      minimalLocalRoute({ provider: "ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" }),
      dshRoute(),
      { kind: "dsh", provider: "deepseek" },
      "bad",
    ],
    webAssist: "yes",
    totalTimeoutMs: 60000,
  });
  assert.equal(config.routes.length, 2);
  assert.equal(config.webAssist, false, "non-boolean webAssist must not become true");
  assert.equal(config.totalTimeoutMs, 60000);
  assert.deepEqual(internals.normalizeSettingsConfig(undefined), {
    routes: [],
    webAssist: false,
    totalTimeoutMs: null,
  });
  assert.deepEqual(internals.normalizeSettingsConfig(null), {
    routes: [],
    webAssist: false,
    totalTimeoutMs: null,
  });

  const draft = internals.configToDraft(config);
  assert.deepEqual(draft, { routes: config.routes, webAssist: false });
  assert.notEqual(draft.routes, config.routes, "draft routes are a fresh array");
  assert.notEqual(draft.routes[0], config.routes[0], "draft route objects are fresh copies");
});

test("settings routes: add/move/remove are immutable and exact", () => {
  const a = internals.makeLocalRoute({
    provider: "lmstudio",
    label: "LM Studio",
    api: "openai",
    baseURL: "http://example.invalid:1234/v1",
    model: "gemma-4-12b-it-qat",
  });
  const b = internals.makeDshRoute("deepseek", "deepseek-chat");
  assert.deepEqual(a, minimalLocalRoute());
  assert.equal("label" in a, false, "available label is not a route field");
  assert.deepEqual(b, { kind: "dsh", provider: "deepseek", model: "deepseek-chat" });
  assert.equal(internals.makeLocalRoute({ provider: "lmstudio", api: "openai", model: "m" }), null);
  assert.equal(internals.makeLocalRoute(null), null);
  assert.equal(internals.makeDshRoute("", "m"), null);
  assert.equal(internals.makeDshRoute("deepseek", "  "), null);

  const empty = [];
  const one = internals.appendRoute(empty, a);
  assert.notEqual(one, empty);
  assert.equal(empty.length, 0);
  assert.deepEqual(one, [a]);
  const two = internals.appendRoute(one, b);
  assert.notEqual(two, one);
  assert.equal(one.length, 1);
  assert.deepEqual(two, [a, b]);
  assert.equal(internals.appendRoute(two, { kind: "unknown" }), two, "invalid route is not appended");
  const duplicateAppend = internals.appendRoute(one, a);
  assert.notEqual(duplicateAppend, one);
  assert.equal(one.length, 1, "input array is not mutated");
  assert.deepEqual(duplicateAppend, [a, a]);

  assert.equal(internals.moveRoute(two, 0, -1), two, "move past the start is a no-op");
  assert.equal(internals.moveRoute(two, 1, 1), two, "move past the end is a no-op");
  assert.equal(internals.moveRoute(two, 5, -1), two);
  assert.equal(internals.moveRoute(two, 0, 0), two);
  assert.equal(internals.moveRoute(two, 0, 2), two);
  assert.equal(internals.moveRoute(two, 0, 0.5), two);
  const swapped = internals.moveRoute(two, 0, 1);
  assert.deepEqual(swapped, [b, a]);
  assert.deepEqual(two, [a, b], "input array is not mutated");
  assert.notEqual(swapped, two);
  assert.deepEqual(internals.moveRoute(two, 1, -1), [b, a]);

  assert.equal(internals.removeRoute(two, 9), two);
  assert.equal(internals.removeRoute(two, -1), two);
  const removed = internals.removeRoute(two, 0);
  assert.deepEqual(removed, [b]);
  assert.deepEqual(two, [a, b]);
  assert.deepEqual(internals.removeRoute(one, 0), []);
  assert.deepEqual(internals.removeRoute(undefined, 0), []);
  assert.deepEqual(internals.moveRoute(undefined, 0, 1), []);
});

test("settings routes: identity ignores optional params and duplicate detection finds matches", () => {
  const base = minimalLocalRoute({ provider: "ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" });
  const withOptions = { ...base, timeoutMs: 15000, temperature: 0.1, reasoningEffort: "" };
  assert.equal(internals.routeIdentity(base), internals.routeIdentity(withOptions));
  assert.equal(internals.routeIdentity({ kind: "mystery", provider: "x" }), "");

  const routes = [internals.makeDshRoute("deepseek", "deepseek-chat"), base];
  assert.equal(internals.findRouteIndex(routes, withOptions), 1);
  assert.equal(internals.findRouteIndex(routes, internals.makeDshRoute("deepseek", "deepseek-chat")), 0);
  assert.equal(internals.findRouteIndex(routes, internals.makeDshRoute("deepseek", "deepseek-reasoner")), -1);
  assert.equal(internals.findRouteIndex(routes, { ...base, model: "other" }), -1);
  assert.equal(internals.findRouteIndex(routes, { ...base, baseURL: "http://example.invalid:11435" }), -1);
  assert.equal(internals.findRouteIndex(routes, { ...base, api: "ollama-chat" }), -1);
  assert.equal(internals.findRouteIndex(routes, null), -1);
  assert.equal(internals.findRouteIndex(undefined, base), -1);
});

test("settings labels: available metadata is used, unknown routes fall back to 'provider / model'", () => {
  const available = internals.normalizeAvailable({
    local: [
      { provider: "lmstudio", label: "LM Studio", api: "openai", baseURL: "http://example.invalid:1234/v1", model: "gemma-4-12b-it-qat" },
      { provider: "ollama", label: "Ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" },
    ],
    dsh: [
      {
        provider: "deepseek",
        displayName: "DeepSeek",
        models: [
          { id: "deepseek-chat", name: "DeepSeek Chat" },
          { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
        ],
      },
    ],
  });
  const local = minimalLocalRoute();
  assert.equal(internals.routeDisplayLabel(local, available), "LM Studio / gemma-4-12b-it-qat");
  assert.equal(internals.routeDisplayMeta(local), "openai · http://example.invalid:1234/v1");
  // Exact provider+model pair not in available -> raw "provider / model" fallback.
  assert.equal(internals.routeDisplayLabel({ ...local, model: "qwen3.8:27b" }, available), "lmstudio / qwen3.8:27b");
  assert.equal(
    internals.routeDisplayLabel(
      { kind: "local", provider: "ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.8:27b" },
      available,
    ),
    "ollama / qwen3.8:27b",
  );
  assert.equal(internals.routeDisplayLabel({ kind: "local", provider: "acme", api: "openai", baseURL: "http://example.invalid", model: "m" }, available), "acme / m");
  assert.equal(internals.routeDisplayLabel({ kind: "dsh", provider: "deepseek", model: "deepseek-chat" }, available), "DeepSeek / DeepSeek Chat");
  assert.equal(internals.routeDisplayLabel({ kind: "dsh", provider: "deepseek", model: "missing-model" }, available), "deepseek / missing-model");
  assert.equal(internals.routeDisplayLabel({ kind: "dsh", provider: "acme", model: "m" }, available), "acme / m");
  assert.equal(internals.routeDisplayLabel({ kind: "dsh", provider: "acme", model: "m" }, undefined), "acme / m");
  assert.equal(internals.routeDisplayLabel(null, available), "");
  assert.equal(internals.routeDisplayMeta({ kind: "dsh", provider: "deepseek", model: "deepseek-chat" }), "");
  assert.equal(internals.routeDisplayMeta(null), "");
});

test("settings available/capabilities normalize malformed payloads strictly", () => {
  const available = internals.normalizeAvailable({
    local: [
      { provider: "lmstudio", label: "LM Studio", api: "openai", baseURL: "http://example.invalid:1234/v1", model: "gemma-4-12b-it-qat" },
      { provider: "ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" },
      { provider: "ollama" },
      null,
      "bad",
    ],
    dsh: [
      { provider: "deepseek", models: [{ id: "deepseek-chat" }, { name: "no id" }, null] },
      { displayName: "No provider" },
      "bad",
    ],
  });
  assert.deepEqual(available.local, [
    { provider: "lmstudio", label: "LM Studio", api: "openai", baseURL: "http://example.invalid:1234/v1", model: "gemma-4-12b-it-qat" },
    { provider: "ollama", label: "ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" },
  ]);
  assert.deepEqual(available.dsh, [
    { provider: "deepseek", displayName: "deepseek", models: [{ id: "deepseek-chat", name: "deepseek-chat" }] },
  ]);
  assert.deepEqual(internals.normalizeAvailable(null), { local: [], dsh: [] });
  assert.deepEqual(internals.normalizeAvailable({ local: "no", dsh: 1 }), { local: [], dsh: [] });

  assert.deepEqual(internals.normalizeCapabilities({ web: true, llm: 1, configEditor: "yes" }), { web: true, llm: false, configEditor: false });
  assert.deepEqual(internals.normalizeCapabilities(undefined), { web: false, llm: false, configEditor: false });
  assert.deepEqual(internals.capabilityWarnings({ web: false, llm: false, configEditor: false }), ["web", "llm", "configEditor"]);
  assert.deepEqual(internals.capabilityWarnings({ web: true, llm: false, configEditor: true }), ["llm"]);
  assert.deepEqual(internals.capabilityWarnings({ web: true, llm: true, configEditor: true }), []);
  assert.equal(internals.canSaveSettings({ web: false, llm: false, configEditor: true }), true);
  assert.equal(internals.canSaveSettings({ web: true, llm: true, configEditor: false }), false);
  assert.equal(internals.canAddDshRoutes({ web: true, llm: true, configEditor: false }), true);
  assert.equal(internals.canAddDshRoutes({ web: true, llm: false, configEditor: true }), false);
  assert.equal(internals.canEnableWebAssist({ web: true }), true);
  assert.equal(internals.canEnableWebAssist({ web: false }), false);
  assert.equal(internals.capabilityWarningKey("web"), "capabilityWeb");
  assert.equal(internals.capabilityWarningKey("llm"), "capabilityLlm");
  assert.equal(internals.capabilityWarningKey("configEditor"), "capabilityConfigEditor");
  assert.equal(internals.capabilityWarningKey("nope"), null);
});

test("settings selectors clamp/fallback to valid local and DSH choices", () => {
  const local = [{ provider: "a" }, { provider: "b" }];
  assert.deepEqual(internals.resolveLocalSelection(local, 1), { index: 1, entry: local[1] });
  assert.deepEqual(internals.resolveLocalSelection(local, 9), { index: 0, entry: local[0] });
  assert.deepEqual(internals.resolveLocalSelection(local, -1), { index: 0, entry: local[0] });
  assert.deepEqual(internals.resolveLocalSelection(local, 0.5), { index: 0, entry: local[0] });
  assert.deepEqual(internals.resolveLocalSelection([], 0), { index: -1, entry: null });
  assert.deepEqual(internals.resolveLocalSelection(undefined, 0), { index: -1, entry: null });

  const dsh = [
    { provider: "empty", displayName: "Empty", models: [] },
    { provider: "deepseek", displayName: "DeepSeek", models: [{ id: "chat", name: "Chat" }, { id: "reasoner", name: "Reasoner" }] },
  ];
  assert.deepEqual(internals.resolveDshSelection(dsh, "deepseek", "reasoner"), {
    provider: "deepseek",
    displayName: "DeepSeek",
    models: [{ id: "chat", name: "Chat" }, { id: "reasoner", name: "Reasoner" }],
    model: "reasoner",
    modelName: "Reasoner",
  });
  // Unknown provider falls back to the first provider that actually has models.
  assert.equal(internals.resolveDshSelection(dsh, "nope", "").provider, "deepseek");
  assert.equal(internals.resolveDshSelection(dsh, "nope", "").model, "chat");
  // Unknown model within a valid provider falls back to that provider's first model.
  assert.equal(internals.resolveDshSelection(dsh, "deepseek", "nope").model, "chat");
  // A provider without models falls back to one that has models.
  assert.equal(internals.resolveDshSelection(dsh, "empty", "").provider, "deepseek");
  // Unknown provider with no models anywhere keeps an existing provider, with an empty model.
  const noModels = [{ provider: "empty", displayName: "Empty", models: [] }];
  assert.deepEqual(internals.resolveDshSelection(noModels, "empty", ""), {
    provider: "empty",
    displayName: "Empty",
    models: [],
    model: "",
    modelName: "",
  });
  assert.equal(internals.resolveDshSelection(noModels, "other", "").provider, "empty");
  assert.equal(internals.resolveDshSelection([], "", ""), null);
  assert.equal(internals.resolveDshSelection(undefined, "", ""), null);
  // Malformed model entries are dropped; displayName/name fall back to ids.
  assert.deepEqual(internals.resolveDshSelection([{ provider: "p", models: [{ id: "m1" }, { id: "" }, null] }], "p", ""), {
    provider: "p",
    displayName: "p",
    models: [{ id: "m1", name: "m1" }],
    model: "m1",
    modelName: "m1",
  });
});

/* =========================================================================
 * 11. Settings: serialization, equality, validation, error text
 * ========================================================================= */

test("settings serialization: POST payload is exactly {routes, webAssist}, apiKey never included", () => {
  const routes = [
    {
      ...localRoute(),
      apiKey: "must-not-leave",
      endpoint: "http://example.invalid/v1/chat/completions",
      probeURL: "http://example.invalid/v1/models",
      label: "LM Studio",
    },
    { ...dshRoute(), timeoutMs: 30000, temperature: 0.2 },
  ];
  const payload = internals.serializeSettingsPayload({ routes, webAssist: true, totalTimeoutMs: 60000, extra: "no" });
  assert.deepEqual(Object.keys(payload), ["routes", "webAssist"]);
  assert.equal(payload.webAssist, true);
  assert.deepEqual(payload.routes, [
    {
      kind: "local",
      provider: "lmstudio",
      api: "openai",
      baseURL: "http://example.invalid:1234/v1",
      model: "gemma-4-12b-it-qat",
      reasoningEffort: "none",
      timeoutMs: 15000,
      maxTokens: 4096,
      temperature: 0.1,
      numCtx: 8192,
    },
    { kind: "dsh", provider: "deepseek", model: "deepseek-chat", timeoutMs: 30000, temperature: 0.2 },
  ]);
  assert.equal(JSON.stringify(payload).includes("apiKey"), false);
  assert.equal(JSON.stringify(payload).includes("must-not-leave"), false);
  assert.equal(payload.routes[0].apiKey, undefined);

  // Invalid routes/unknown kinds are never forwarded.
  assert.deepEqual(
    internals.serializeSettingsPayload({ routes: [{ kind: "mystery", provider: "x", model: "y" }, null, "bad"], webAssist: 1 }),
    { routes: [], webAssist: false },
  );
  assert.deepEqual(internals.serializeSettingsPayload(null), { routes: [], webAssist: false });
  assert.deepEqual(internals.serializeSettingsPayload({ routes: "nope", webAssist: true }), { routes: [], webAssist: true });
});

test("settings equality: exact for dirty state, subset-tolerant for save verification", () => {
  const desired = {
    routes: [
      minimalLocalRoute(),
      { ...dshRoute(), timeoutMs: 30000 },
    ],
    webAssist: false,
  };
  assert.equal(internals.settingsEqual(desired, internals.configToDraft(desired)), true);
  assert.equal(internals.settingsEqual(desired, { ...desired, webAssist: true }), false);
  assert.equal(internals.settingsEqual(desired, { routes: [desired.routes[1], desired.routes[0]], webAssist: false }), false);
  assert.equal(internals.settingsEqual(desired, { ...desired, totalTimeoutMs: 99999 }), true, "totalTimeoutMs is not part of dirty comparison");

  const actualWithServerDefaults = {
    routes: [
      { ...desired.routes[0], apiKey: "server-secret", reasoningEffort: "none", timeoutMs: 15000, maxTokens: 4096, temperature: 0.1, numCtx: 8192 },
      { ...desired.routes[1], maxTokens: 2048, temperature: 0.2 },
    ],
    webAssist: false,
  };
  assert.equal(internals.settingsEqual(desired, actualWithServerDefaults), false, "dirty check sees server defaults as changes");
  assert.equal(internals.settingsApplied(desired, actualWithServerDefaults), true, "save verification accepts server-added defaults");
  assert.equal(internals.settingsApplied(desired, { ...actualWithServerDefaults, webAssist: true }), false);
  assert.equal(internals.settingsApplied(desired, { ...actualWithServerDefaults, routes: actualWithServerDefaults.routes.slice(0, 1) }), false);
  assert.equal(internals.settingsApplied(desired, { ...actualWithServerDefaults, routes: [actualWithServerDefaults.routes[1], actualWithServerDefaults.routes[0]] }), false);

  // A minimal desired route accepts any server-added optional value...
  assert.equal(
    internals.settingsApplied(desired, {
      ...actualWithServerDefaults,
      routes: [{ ...actualWithServerDefaults.routes[0], timeoutMs: 9000 }, actualWithServerDefaults.routes[1]],
    }),
    true,
  );
  // ...but if the draft carries an explicit optional value, the applied config must match it.
  const explicitDesired = {
    ...desired,
    routes: [{ ...desired.routes[0], timeoutMs: 15000 }, desired.routes[1]],
  };
  assert.equal(
    internals.settingsApplied(explicitDesired, {
      ...actualWithServerDefaults,
      routes: [{ ...actualWithServerDefaults.routes[0], timeoutMs: 9000 }, actualWithServerDefaults.routes[1]],
    }),
    false,
  );
  assert.equal(internals.settingsApplied(explicitDesired, actualWithServerDefaults), true);

  // apiKey alone never causes a mismatch; null/malformed inputs are rejected.
  assert.equal(
    internals.settingsApplied(desired, {
      routes: [{ ...desired.routes[0], apiKey: "x" }, desired.routes[1]],
      webAssist: false,
    }),
    true,
  );
  assert.equal(internals.settingsApplied(desired, desired), true);
  assert.equal(internals.settingsApplied(desired, null), false);
  assert.equal(internals.settingsApplied(null, desired), false);
});

test("settings validation: routes must be complete and unique; webAssist must be boolean", () => {
  const ok = {
    routes: [minimalLocalRoute(), dshRoute()],
    webAssist: true,
  };
  assert.deepEqual(internals.validateSettingsDraft(ok), { ok: true, errors: [] });
  // The Host settings API requires at least one route.
  assert.deepEqual(internals.validateSettingsDraft({ routes: [], webAssist: false }), {
    ok: false,
    errors: [{ code: "EMPTY_ROUTES" }],
  });
  assert.deepEqual(
    internals.validateSettingsDraft({ routes: [], webAssist: "bad" }),
    { ok: false, errors: [{ code: "INVALID_WEB_ASSIST" }, { code: "EMPTY_ROUTES" }] },
  );
  assert.deepEqual(internals.validateSettingsDraft({ routes: [minimalLocalRoute()], webAssist: false }), { ok: true, errors: [] });

  const duplicate = internals.validateSettingsDraft({
    routes: [minimalLocalRoute(), { ...minimalLocalRoute(), timeoutMs: 1234 }],
    webAssist: false,
  });
  assert.deepEqual(duplicate, { ok: false, errors: [{ code: "DUPLICATE_ROUTE", index: 1 }] });

  const invalid = internals.validateSettingsDraft({
    routes: [minimalLocalRoute(), { kind: "dsh", provider: "deepseek" }],
    webAssist: false,
  });
  assert.deepEqual(invalid, { ok: false, errors: [{ code: "INVALID_ROUTE", index: 1 }] });

  assert.deepEqual(internals.validateSettingsDraft({ routes: ok.routes, webAssist: "true" }), {
    ok: false,
    errors: [{ code: "INVALID_WEB_ASSIST" }],
  });
  assert.deepEqual(internals.validateSettingsDraft({ routes: "nope", webAssist: true }), {
    ok: false,
    errors: [{ code: "INVALID_ROUTES" }],
  });
  assert.equal(internals.validateSettingsDraft(null).ok, false);
  assert.deepEqual(internals.validateSettingsDraft(null), { ok: false, errors: [{ code: "INVALID_ROUTES" }] });
});

test("settings error descriptions use locale with safe code suffixes", () => {
  const tr = internals.makeT(undefined);
  assert.equal(internals.describeSettingsError({ code: "http-403", status: 403 }, "load", tr), "载入设置失败 (http-403)");
  assert.equal(internals.describeSettingsError({ code: "network" }, "save", tr), "保存设置失败 (network)");
  assert.equal(
    internals.describeSettingsError({ code: "DUPLICATE_ROUTE", validation: true }, "save", tr),
    "路由列表中存在重复项，请先移除重复项。",
  );
  assert.equal(
    internals.describeSettingsError({ code: "INVALID_ROUTE", validation: true }, "save", tr),
    "存在不完整或无效的路由，请移除后重新添加。",
  );
  assert.equal(
    internals.describeSettingsError({ code: "INVALID_WEB_ASSIST", validation: true }, "save", tr),
    "联网辅助检索设置无效。",
  );
  assert.equal(
    internals.describeSettingsError({ code: "EMPTY_ROUTES", validation: true }, "save", tr),
    "至少需要保留一条翻译路由。",
  );
  assert.equal(internals.describeSettingsError({ code: "bad code with spaces" }, "load", tr), "载入设置失败");
  assert.equal(internals.describeSettingsError(null, "save", tr), "保存设置失败");
  // Host validation details are shown after the code, sanitized and length-limited.
  assert.equal(
    internals.describeSettingsError(
      { code: "BAD_REQUEST", status: 400, detail: "routes[0] needs a non-empty model" },
      "save",
      tr,
    ),
    "保存设置失败 (BAD_REQUEST: routes[0] needs a non-empty model)",
  );
  assert.equal(
    internals.describeSettingsError({ code: "CONFIG_WRITE_FAILED", detail: "CONFIG_WRITE_FAILED" }, "save", tr),
    "保存设置失败 (CONFIG_WRITE_FAILED)",
    "a detail equal to the code is not repeated",
  );
  assert.equal(
    internals.describeSettingsError({ code: "BAD_REQUEST", detail: "a\u0000b\n\tc   d" }, "save", tr),
    "保存设置失败 (BAD_REQUEST: a b c d)",
  );
  assert.equal(internals.settingsErrorDetail({ detail: "x".repeat(500) }).length, 160);
  assert.equal(internals.settingsErrorDetail({ detail: 42 }), "");
  assert.equal(internals.settingsErrorDetail(null), "");
  const en = internals.makeT((key) => internals.TEXT_EN[key] || key);
  assert.equal(internals.describeSettingsError({ code: "http-401" }, "load", en), "Could not load settings (http-401)");
  assert.equal(
    internals.describeSettingsError({ code: "DUPLICATE_ROUTE", validation: true }, "save", en),
    "The route list contains duplicate entries. Remove the duplicates first.",
  );
  assert.equal(internals.settingsNoticeText("saved", tr), "设置已保存。");
  assert.equal(internals.settingsNoticeText("savedAfterRecovery", tr), "设置已保存。Host 热重载中断了响应，已重新读取并确认新设置生效。");
  assert.equal(internals.settingsNoticeText(null, tr), "");
  assert.equal(internals.settingsErrorCode({ code: "a".repeat(65) }), "");
  assert.equal(internals.settingsErrorCode("not an object"), "");
});

test("settings locale: new keys exist in both dictionaries and carry the privacy/API-key notes", () => {
  const newKeys = [
    "settingsTitle",
    "settingsIntro",
    "routesTitle",
    "routesHint",
    "routesEmpty",
    "badgeLocal",
    "badgeDsh",
    "moveUp",
    "moveDown",
    "remove",
    "add",
    "addLocalTitle",
    "addLocalHint",
    "addLocalEmpty",
    "allLocalAdded",
    "addDshTitle",
    "dshNote",
    "addDshEmpty",
    "allDshAdded",
    "dshProviderLabel",
    "dshModelLabel",
    "webAssistTitle",
    "webAssistLabel",
    "webAssistPrivacy",
    "capabilityWeb",
    "capabilityLlm",
    "capabilityConfigEditor",
    "save",
    "saving",
    "reload",
    "loading",
    "unsavedChanges",
    "saved",
    "savedAfterRecovery",
    "loadFailed",
    "saveFailed",
    "validationInvalidRoute",
    "validationDuplicateRoute",
    "validationEmptyRoutes",
    "validationInvalidWebAssist",
    "timeoutLabel",
    "timeoutHint",
  ];
  for (const key of newKeys) {
    assert.equal(typeof internals.TEXT_EN[key], "string", "EN " + key);
    assert.equal(typeof internals.TEXT_ZH[key], "string", "ZH " + key);
    assert.notEqual(internals.TEXT_EN[key], "", "EN " + key + " must not be empty");
    assert.notEqual(internals.TEXT_ZH[key], "", "ZH " + key + " must not be empty");
  }
  assert.match(internals.TEXT_ZH.webAssistPrivacy, /搜索查询/);
  assert.match(internals.TEXT_ZH.webAssistPrivacy, /网页搜索提供方/);
  assert.match(internals.TEXT_EN.webAssistPrivacy, /search queries/i);
  assert.match(internals.TEXT_EN.webAssistPrivacy, /web search provider/i);
  assert.match(internals.TEXT_ZH.dshNote, /API Key/);
  assert.match(internals.TEXT_ZH.dshNote, /DSH/);
  assert.match(internals.TEXT_EN.dshNote, /API keys/);
  // No target-language selector copy should exist: the only language is zh-CN.
  // (Avoid /locale/ here: "addLocalEmpty" contains the letters "locale".)
  for (const key of Object.keys(internals.TEXT_EN)) {
    assert.doesNotMatch(key, /target|language/i, "unexpected target-language key: " + key);
  }
  const tr = internals.makeT(undefined);
  assert.equal(tr("save"), "保存");
  assert.equal(tr("badgeDsh"), "DSH 在线");
});

/* =========================================================================
 * 12. Settings transport
 * ========================================================================= */

test("fetchSettings: same-origin GET, no auth header, normalized response", async () => {
  const { fn, calls } = captureFetch(() =>
    jsonResponse(200, {
      ok: true,
      config: {
        routes: [{ ...minimalLocalRoute(), apiKey: "leak", timeoutMs: 15000 }],
        webAssist: true,
        totalTimeoutMs: 60000,
      },
      available: {
        local: [{ provider: "lmstudio", label: "LM Studio", api: "openai", baseURL: "http://example.invalid:1234/v1", model: "gemma-4-12b-it-qat" }],
        dsh: [{ provider: "deepseek", displayName: "DeepSeek", models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] }],
      },
      capabilities: { web: true, llm: true, configEditor: true },
    }),
  );
  const result = await internals.fetchSettings({ fetchImpl: fn });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, "/cn-reason-local/settings");
  assert.equal(init.method, "GET");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.equal(init.body, undefined);
  assert.equal(init.headers, undefined);
  assert.ok(init.signal, "an AbortSignal is forwarded to fetch");
  assert.deepEqual(result.config.routes, [{ ...minimalLocalRoute(), timeoutMs: 15000 }]);
  assert.equal("apiKey" in result.config.routes[0], false);
  assert.equal(result.config.webAssist, true);
  assert.equal(result.config.totalTimeoutMs, 60000);
  assert.deepEqual(result.capabilities, { web: true, llm: true, configEditor: true });
  assert.equal(result.available.local.length, 1);
  assert.equal(result.available.dsh[0].displayName, "DeepSeek");
});

test("fetchSettings: HTTP/auth/network/parse errors become typed failures", async () => {
  const cases = [
    { status: 401, body: "", code: "http-401" },
    { status: 403, body: "", code: "http-403" },
    { status: 404, body: "", code: "http-404" },
    { status: 500, body: { ok: false, error: "INTERNAL_ERROR", message: "boom" }, code: "INTERNAL_ERROR" },
    { status: 503, body: { ok: false, error: { code: "SETTINGS_UNAVAILABLE", message: "down" } }, code: "SETTINGS_UNAVAILABLE" },
    { status: 200, body: "", code: "parse" },
    { status: 200, body: "not json", code: "parse" },
    { status: 200, body: { ok: false, error: "SETTINGS_UNAVAILABLE" }, code: "SETTINGS_UNAVAILABLE" },
  ];
  for (const item of cases) {
    const { fn, calls } = captureFetch(() => jsonResponse(item.status, item.body));
    await assert.rejects(
      () => internals.fetchSettings({ fetchImpl: fn }),
      (error) => {
        assert.equal(error.code, item.code, "status " + item.status);
        return true;
      },
    );
    assert.equal(calls.length, 1);
  }

  // HTTP error keeps status for callers that care about 4xx vs 5xx.
  const { fn: httpFn } = captureFetch(() => jsonResponse(503, { ok: false, error: "DOWN", message: "retry later" }));
  await assert.rejects(
    () => internals.fetchSettings({ fetchImpl: httpFn }),
    (error) => {
      assert.equal(error.code, "DOWN");
      assert.equal(error.status, 503);
      assert.equal(error.detail, "retry later");
      return true;
    },
  );

  await assert.rejects(
    () =>
      internals.fetchSettings({
        fetchImpl: async () => {
          throw new TypeError("Failed to fetch");
        },
      }),
    (error) => {
      assert.equal(error.code, "network");
      return true;
    },
  );

  const hanging = [];
  await assert.rejects(
    () => internals.fetchSettings({ fetchImpl: hangingFetch(hanging), timeoutMs: 25 }),
    (error) => {
      assert.equal(error.code, "timeout");
      return true;
    },
  );
  assert.equal(hanging.length, 1);

  const preAborted = new AbortController();
  preAborted.abort();
  let called = false;
  await assert.rejects(
    () =>
      internals.fetchSettings({
        signal: preAborted.signal,
        fetchImpl: async () => {
          called = true;
          return jsonResponse(200, settingsBody([], false));
        },
      }),
    (error) => {
      assert.equal(error.code, "aborted");
      return true;
    },
  );
  assert.equal(called, false);
});

test("postSettings: strict {routes, webAssist} body, same-origin, no apiKey", async () => {
  const { fn, calls } = captureFetch(() => jsonResponse(200, { ok: true }));
  const payload = {
    routes: [
      {
        ...localRoute(),
        apiKey: "must-not-leave",
        endpoint: "http://example.invalid/x",
        probeURL: "http://example.invalid/y",
        label: "LM Studio",
      },
      { ...dshRoute(), timeoutMs: 30000, maxTokens: 2048, temperature: 0.2, reasoningEffort: "low" },
    ],
    webAssist: true,
    totalTimeoutMs: 60000,
    apiKey: "top-level-secret",
  };
  const result = await internals.postSettings(payload, { fetchImpl: fn });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  const { url, init } = calls[0];
  assert.equal(url, "/cn-reason-local/settings");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.equal(init.redirect, "error");
  assert.deepEqual(init.headers, { "Content-Type": "application/json" });
  assert.equal(init.headers.Authorization, undefined);
  assert.equal(init.headers.authorization, undefined);
  assert.ok(init.signal);
  const body = JSON.parse(init.body);
  assert.deepEqual(Object.keys(body), ["routes", "webAssist"]);
  assert.equal(body.webAssist, true);
  assert.deepEqual(body.routes, [
    {
      kind: "local",
      provider: "lmstudio",
      api: "openai",
      baseURL: "http://example.invalid:1234/v1",
      model: "gemma-4-12b-it-qat",
      reasoningEffort: "none",
      timeoutMs: 15000,
      maxTokens: 4096,
      temperature: 0.1,
      numCtx: 8192,
    },
    {
      kind: "dsh",
      provider: "deepseek",
      model: "deepseek-chat",
      reasoningEffort: "low",
      timeoutMs: 30000,
      maxTokens: 2048,
      temperature: 0.2,
    },
  ]);
  assert.equal(init.body.includes("apiKey"), false);
  assert.equal(init.body.includes("must-not-leave"), false);
  assert.equal(init.body.includes("top-level-secret"), false);
});

test("postSettings: HTTP errors, ok:false and network drops are typed", async () => {
  const { fn } = captureFetch(() => jsonResponse(400, { ok: false, error: "INVALID_ROUTES", message: "bad routes" }));
  await assert.rejects(
    () => internals.postSettings({ routes: [], webAssist: false }, { fetchImpl: fn }),
    (error) => {
      assert.equal(error.code, "INVALID_ROUTES");
      assert.equal(error.status, 400);
      return true;
    },
  );
  const { fn: fn2 } = captureFetch(() => jsonResponse(200, { ok: false, error: "CONFIG_WRITE_FAILED" }));
  await assert.rejects(
    () => internals.postSettings({ routes: [], webAssist: false }, { fetchImpl: fn2 }),
    (error) => {
      assert.equal(error.code, "CONFIG_WRITE_FAILED");
      assert.equal(error.status, undefined);
      return true;
    },
  );
  await assert.rejects(
    () =>
      internals.postSettings(
        { routes: [], webAssist: false },
        {
          fetchImpl: async () => {
            throw new TypeError("Failed to fetch");
          },
        },
      ),
    (error) => {
      assert.equal(error.code, "network");
      return true;
    },
  );
});

/* =========================================================================
 * 13. Settings save recovery (POST drop + re-GET verification)
 * ========================================================================= */

test("saveSettingsWithRecovery: POST success then GET confirms and returns refreshed settings", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  const { fn, calls } = captureFetch((url, init) => {
    if (init.method === "POST") return jsonResponse(200, { ok: true });
    return jsonResponse(200, settingsBody([localRoute(), dshRoute()], true));
  });
  const outcome = await internals.saveSettingsWithRecovery(desired, { fetchImpl: fn, verifyDelays: [0] });
  assert.equal(outcome.applied, true);
  assert.equal(outcome.recovered, false);
  assert.ok(outcome.settings);
  assert.equal(outcome.settings.config.routes.length, 2);
  assert.equal(outcome.settings.config.webAssist, true);
  assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET"]);
  const posted = JSON.parse(calls[0].init.body);
  assert.deepEqual(Object.keys(posted), ["routes", "webAssist"]);
  assert.equal(posted.webAssist, true);
});

test("saveSettingsWithRecovery: dropped POST response is recovered by delayed re-GET + compare", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  const { fn, calls } = captureFetch((url, init, count) => {
    if (init.method === "POST") throw new TypeError("Failed to fetch");
    // First verification GET still sees the old config; a later one sees the save applied.
    if (count === 2) return jsonResponse(200, settingsBody([localRoute()], false));
    return jsonResponse(200, settingsBody([localRoute(), dshRoute()], true));
  });
  const started = Date.now();
  const outcome = await internals.saveSettingsWithRecovery(desired, { fetchImpl: fn, verifyDelays: [0, 5] });
  assert.equal(outcome.applied, true);
  assert.equal(outcome.recovered, true);
  assert.ok(outcome.settings);
  assert.equal(outcome.settings.config.webAssist, true);
  assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET", "GET"]);
  assert.ok(Date.now() - started < 1000, "delays are bounded by the supplied sequence");
});

test("saveSettingsWithRecovery: failed POST that truly did not apply surfaces the original error after retries", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  const { fn, calls } = captureFetch((url, init) => {
    if (init.method === "POST") throw new TypeError("Failed to fetch");
    return jsonResponse(200, settingsBody([localRoute()], false));
  });
  await assert.rejects(
    () => internals.saveSettingsWithRecovery(desired, { fetchImpl: fn, verifyDelays: [0, 0, 0] }),
    (error) => {
      assert.equal(error.code, "network");
      return true;
    },
  );
  assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET", "GET", "GET"]);
});

test("saveSettingsWithRecovery: definitive 4xx rejection is verified once and then surfaced", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  const { fn, calls } = captureFetch((url, init) => {
    if (init.method === "POST") return jsonResponse(400, { ok: false, error: "INVALID_ROUTES" });
    return jsonResponse(200, settingsBody([localRoute()], false));
  });
  await assert.rejects(
    () => internals.saveSettingsWithRecovery(desired, { fetchImpl: fn, verifyDelays: [0, 0, 0] }),
    (error) => {
      assert.equal(error.code, "INVALID_ROUTES");
      assert.equal(error.status, 400);
      return true;
    },
  );
  assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET"], "4xx is not retried");
});

test("saveSettingsWithRecovery: 5xx rejection is retried/verified and can recover when the save applied", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  const { fn, calls } = captureFetch((url, init, count) => {
    if (init.method === "POST") return jsonResponse(500, { ok: false, error: "INTERNAL_ERROR" });
    if (count === 2) return jsonResponse(200, settingsBody([localRoute()], false));
    return jsonResponse(200, settingsBody([localRoute(), dshRoute()], true));
  });
  const outcome = await internals.saveSettingsWithRecovery(desired, { fetchImpl: fn, verifyDelays: [0, 0] });
  assert.equal(outcome.applied, true);
  assert.equal(outcome.recovered, true);
  assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET", "GET"]);

  // 5xx whose verification never sees the save applied surfaces the 5xx code/status.
  const { fn: fn2, calls: calls2 } = captureFetch((url, init) => {
    if (init.method === "POST") return jsonResponse(503, { ok: false, error: "UNAVAILABLE" });
    return jsonResponse(200, settingsBody([localRoute()], false));
  });
  await assert.rejects(
    () => internals.saveSettingsWithRecovery(desired, { fetchImpl: fn2, verifyDelays: [0, 0] }),
    (error) => {
      assert.equal(error.code, "UNAVAILABLE");
      assert.equal(error.status, 503);
      return true;
    },
  );
  assert.deepEqual(calls2.map((call) => call.init.method), ["POST", "GET", "GET"]);
});

test("saveSettingsWithRecovery: POST success is trusted when refresh is stale or fails", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  // GET keeps returning the old config.
  const { fn, calls } = captureFetch((url, init) => {
    if (init.method === "POST") return jsonResponse(200, { ok: true });
    return jsonResponse(200, settingsBody([localRoute()], false));
  });
  const stale = await internals.saveSettingsWithRecovery(desired, { fetchImpl: fn, verifyDelays: [0, 0] });
  assert.equal(stale.applied, true);
  assert.equal(stale.recovered, false);
  assert.equal(stale.settings, null);
  assert.deepEqual(calls.map((call) => call.init.method), ["POST", "GET", "GET"]);

  // GET fails entirely (Host restarting).
  const { fn: fn2, calls: calls2 } = captureFetch((url, init) => {
    if (init.method === "POST") return jsonResponse(200, { ok: true });
    throw new TypeError("Failed to fetch");
  });
  const down = await internals.saveSettingsWithRecovery(desired, { fetchImpl: fn2, verifyDelays: [0] });
  assert.equal(down.applied, true);
  assert.equal(down.recovered, false);
  assert.equal(down.settings, null);
  assert.deepEqual(calls2.map((call) => call.init.method), ["POST", "GET"]);
});

test("saveSettingsWithRecovery: invalid drafts fail before any network call", async () => {
  let called = 0;
  const fetchImpl = async () => {
    called += 1;
    return jsonResponse(200, { ok: true });
  };
  await assert.rejects(
    () =>
      internals.saveSettingsWithRecovery(
        { routes: [dshRoute(), dshRoute()], webAssist: false },
        { fetchImpl },
      ),
    (error) => {
      assert.equal(error.code, "DUPLICATE_ROUTE");
      assert.equal(error.validation, true);
      return true;
    },
  );
  assert.equal(called, 0);
  await assert.rejects(
    () => internals.saveSettingsWithRecovery({ routes: "bad", webAssist: false }, { fetchImpl }),
    (error) => {
      assert.equal(error.code, "INVALID_ROUTES");
      assert.equal(error.validation, true);
      return true;
    },
  );
  assert.equal(called, 0);
  await assert.rejects(
    () => internals.saveSettingsWithRecovery({ routes: [], webAssist: false }, { fetchImpl }),
    (error) => {
      assert.equal(error.code, "EMPTY_ROUTES");
      assert.equal(error.validation, true);
      return true;
    },
  );
  assert.equal(called, 0);
});

test("saveSettingsWithRecovery: pre-abort and in-flight abort reject with 'aborted'", async () => {
  const desired = { routes: [localRoute(), dshRoute()], webAssist: true };
  const pre = new AbortController();
  pre.abort();
  let called = 0;
  await assert.rejects(
    () =>
      internals.saveSettingsWithRecovery(desired, {
        signal: pre.signal,
        fetchImpl: async () => {
          called += 1;
          return jsonResponse(200, { ok: true });
        },
      }),
    (error) => {
      assert.equal(error.code, "aborted");
      return true;
    },
  );
  assert.equal(called, 0);

  // POST drops; the first verification GET still sees the old config; abort during
  // the long retry delay.
  const controller = new AbortController();
  const { fn, calls } = captureFetch((url, init) => {
    if (init.method === "POST") throw new TypeError("Failed to fetch");
    return jsonResponse(200, settingsBody([localRoute()], false));
  });
  const pending = internals.saveSettingsWithRecovery(desired, {
    fetchImpl: fn,
    signal: controller.signal,
    verifyDelays: [0, 5000],
  });
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(
    () => pending,
    (error) => {
      assert.equal(error.code, "aborted");
      return true;
    },
  );
  assert.ok(calls.length >= 2);
  assert.deepEqual(calls.map((call) => call.init.method).slice(0, 2), ["POST", "GET"]);
});

/* =========================================================================
 * 14. Settings page component (tiny hooks renderer; no real React/DOM)
 * ========================================================================= */

const HARNESS_AVAILABLE = {
  local: [
    { provider: "lmstudio", label: "LM Studio", api: "openai", baseURL: "http://example.invalid:1234/v1", model: "gemma-4-12b-it-qat" },
    { provider: "ollama", label: "Ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" },
  ],
  dsh: [
    {
      provider: "deepseek",
      displayName: "DeepSeek",
      models: [
        { id: "deepseek-chat", name: "DeepSeek Chat" },
        { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
      ],
    },
  ],
};

function sameDeps(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!Object.is(a[i], b[i])) return false;
  }
  return true;
}

/**
 * Minimal React hooks runner for a single function component. It supports the
 * hooks SettingsPage uses (useState/useRef/useMemo/useEffect), runs effects after
 * render, rerenders on state changes, and cleans effects up on unmount. The
 * rendered output is the plain object tree produced by the ReactStub; no DOM or
 * real React is involved. This catches wiring/state-machine bugs in the page
 * without adding any dependency.
 */
function createSettingsHarness(Component, props) {
  const hooks = [];
  let index = 0;
  let tree = null;
  let mounted = true;
  let pendingEffects = [];
  let rerenderRequested = false;
  let renderScheduled = false;
  let renderCount = 0;

  const schedule = () => {
    if (!mounted) return;
    rerenderRequested = true;
    if (renderScheduled) return;
    renderScheduled = true;
    queueMicrotask(() => {
      renderScheduled = false;
      if (!mounted) return;
      renderLoop();
    });
  };

  const runtime = {
    useState(initial) {
      const slot = index;
      index += 1;
      if (hooks[slot] === undefined) {
        hooks[slot] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
      }
      const hook = hooks[slot];
      const setValue = (next) => {
        if (!mounted) return;
        const value = typeof next === "function" ? next(hook.value) : next;
        if (Object.is(value, hook.value)) return;
        hook.value = value;
        schedule();
      };
      return [hook.value, setValue];
    },
    useRef(initial) {
      const slot = index;
      index += 1;
      if (hooks[slot] === undefined) hooks[slot] = { kind: "ref", ref: { current: initial } };
      return hooks[slot].ref;
    },
    useMemo(factory, deps) {
      const slot = index;
      index += 1;
      const hook = hooks[slot];
      if (hook === undefined || hook.kind !== "memo" || !sameDeps(hook.deps, deps)) {
        hooks[slot] = { kind: "memo", value: factory(), deps };
      }
      return hooks[slot].value;
    },
    useEffect(effect, deps) {
      const slot = index;
      index += 1;
      const hook = hooks[slot];
      if (hook !== undefined && hook.kind === "effect" && sameDeps(hook.deps, deps)) return;
      const entry = {
        kind: "effect",
        deps,
        cleanup: hook !== undefined && hook.kind === "effect" ? hook.cleanup : undefined,
        effect,
      };
      hooks[slot] = entry;
      pendingEffects.push(entry);
    },
  };

  function renderLoop() {
    if (!mounted) return;
    renderCount += 1;
    if (renderCount > 200) throw new Error("settings harness render loop");
    index = 0;
    rerenderRequested = false;
    pendingEffects = [];
    const previous = hookRuntime.current;
    hookRuntime.current = runtime;
    try {
      tree = Component(props);
    } finally {
      hookRuntime.current = previous;
    }
    const queued = pendingEffects;
    pendingEffects = [];
    for (const entry of queued) {
      if (typeof entry.cleanup === "function") {
        try {
          entry.cleanup();
        } catch (_error) {
          /* harness cleanup failures are not part of the assertion surface */
        }
      }
      const cleanup = entry.effect();
      entry.cleanup = typeof cleanup === "function" ? cleanup : undefined;
    }
    if (rerenderRequested) {
      rerenderRequested = false;
      renderLoop();
    }
  }

  renderLoop();
  return {
    get tree() {
      return tree;
    },
    unmount() {
      if (!mounted) return;
      mounted = false;
      for (const hook of hooks) {
        if (hook !== undefined && hook.kind === "effect" && typeof hook.cleanup === "function") {
          try {
            hook.cleanup();
          } catch (_error) {
            /* ignore */
          }
          hook.cleanup = undefined;
        }
      }
    },
  };
}

function findNodes(node, predicate, out) {
  const found = out || [];
  if (node === null || node === undefined) return found;
  if (Array.isArray(node)) {
    for (const child of node) findNodes(child, predicate, found);
    return found;
  }
  if (typeof node !== "object") return found;
  if (predicate(node)) found.push(node);
  for (const child of node.children || []) findNodes(child, predicate, found);
  return found;
}

function findOne(node, predicate) {
  const found = findNodes(node, predicate);
  assert.ok(found.length > 0, "expected node not found in rendered tree");
  return found[0];
}

function textOf(node) {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (node && typeof node === "object") return (node.children || []).map(textOf).join("");
  return "";
}

function settingsRoot(harness) {
  return findOne(harness.tree, (node) => node.props && node.props["data-cn-reason-local-settings"] === "true");
}

function routeNodes(harness) {
  return findNodes(
    harness.tree,
    (node) =>
      node.props &&
      node.props["data-route-kind"] !== undefined &&
      node.props["data-route-index"] !== undefined,
  );
}

function harnessServer(initial, options) {
  const opts = options || {};
  const state = {
    routes: initial.routes,
    webAssist: initial.webAssist,
    capabilities: opts.capabilities || { web: true, llm: true, configEditor: true },
    available: opts.available || HARNESS_AVAILABLE,
  };
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    const method = init && init.method ? init.method : "GET";
    if (method === "GET") {
      return jsonResponse(200, {
        ok: true,
        config: { routes: state.routes, webAssist: state.webAssist, totalTimeoutMs: 60000 },
        available: state.available,
        capabilities: state.capabilities,
      });
    }
    if (method === "POST") {
      const body = JSON.parse(init.body);
      if (typeof opts.onPost === "function") {
        const failure = opts.onPost(body, state);
        if (failure) return failure;
      }
      state.routes = body.routes;
      state.webAssist = body.webAssist;
      return jsonResponse(200, { ok: true });
    }
    throw new Error("unexpected HTTP method " + method);
  };
  return { state, calls, fetchImpl };
}

test("settings UI: load, add local/DSH models, reorder, toggle webAssist, save, remove, reload", async () => {
  const server = harnessServer({ routes: [localRoute()], webAssist: false });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = server.fetchImpl;
  const harness = createSettingsHarness(internals.SettingsPage, { t: undefined });
  try {
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "ready");
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "false");
    assert.equal(server.calls.length, 1);
    assert.equal(server.calls[0].url, "/cn-reason-local/settings");
    assert.equal(server.calls[0].init.method, "GET");
    assert.equal(server.calls[0].init.credentials, "same-origin");
    assert.equal(server.calls[0].init.headers, undefined);
    assert.equal(findNodes(harness.tree, (node) => node.props && node.props["data-capability-warnings"] === "true").length, 0);

    // Existing local route: badge, label, metadata, action buttons.
    let routes = routeNodes(harness);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].props["data-route-kind"], "local");
    assert.equal(routes[0].props["data-route-index"], 0);
    assert.equal(routes[0].props["data-route-provider"], "lmstudio");
    assert.equal(routes[0].props["data-route-model"], "gemma-4-12b-it-qat");
    const routeText = textOf(routes[0]);
    assert.match(routeText, /本地/);
    assert.match(routeText, /LM Studio \/ gemma-4-12b-it-qat/);
    assert.match(routeText, /openai · http:\/\/example\.invalid:1234\/v1/);
    assert.match(routeText, /上移/);
    assert.match(routeText, /下移/);
    assert.match(routeText, /移除/);
    let actions = findNodes(routes[0], (node) => node.props && node.props["data-route-action"] !== undefined);
    assert.deepEqual(actions.map((node) => node.props["data-route-action"]), ["up", "down", "remove"]);
    assert.equal(actions[0].props.disabled, true, "first route cannot move up");
    assert.equal(actions[1].props.disabled, true, "the only route cannot move down");
    assert.equal(actions[2].props.disabled, false);

    // Add-local selector only offers models that are not already in the list.
    let localSelect = findOne(harness.tree, (node) => node.props && node.props["data-add-local-select"] === "true");
    let localOptions = findNodes(localSelect, (node) => node.type === "option");
    assert.equal(localOptions.length, 1);
    assert.equal(localOptions[0].props.value, "0");
    assert.equal(textOf(localOptions[0]), "Ollama / qwen3.5:0.8b");
    // Add-DSH selectors default to the first provider/model.
    let providerSelect = findOne(harness.tree, (node) => node.props && node.props["data-add-dsh-provider"] === "true");
    let modelSelect = findOne(harness.tree, (node) => node.props && node.props["data-add-dsh-model"] === "true");
    assert.equal(providerSelect.props.value, "deepseek");
    assert.equal(modelSelect.props.value, "deepseek-chat");
    assert.deepEqual(
      findNodes(modelSelect, (node) => node.type === "option").map((node) => node.props.value),
      ["deepseek-chat", "deepseek-reasoner"],
    );

    // Explanations: DSH credentials note, webAssist privacy warning, timeout.
    assert.match(
      textOf(findOne(harness.tree, (node) => node.props && node.props["data-dsh-note"] === "true")),
      /DSH 在线模型与 API Key/,
    );
    assert.match(
      textOf(findOne(harness.tree, (node) => node.props && node.props["data-dsh-note"] === "true")),
      /本插件不保存任何 API Key/,
    );
    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-web-assist"] === "true").props.checked,
      false,
    );
    const privacy = findOne(harness.tree, (node) => node.props && node.props["data-web-assist-warning"] === "true");
    assert.match(textOf(privacy), /搜索查询/);
    assert.match(textOf(privacy), /网页搜索提供方/);
    assert.equal(privacy.props["data-web-assist-enabled"], "false");
    assert.match(
      textOf(findOne(harness.tree, (node) => node.props && node.props["data-settings-timeout"] === "true")),
      /60000/,
    );

    const saveButton = () => findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true");
    const reloadButton = () => findOne(harness.tree, (node) => node.props && node.props["data-reload-settings"] === "true");
    assert.equal(saveButton().props.disabled, true, "nothing to save yet");
    assert.equal(reloadButton().props.disabled, false);

    // Add the Ollama local model.
    findOne(harness.tree, (node) => node.props && node.props["data-add-local"] === "true").props.onClick();
    await waitFor(() => routeNodes(harness).length === 2);
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "true");
    assert.equal(settingsRoot(harness).props["data-settings-state"], "ready");
    routes = routeNodes(harness);
    assert.equal(routes[1].props["data-route-kind"], "local");
    assert.equal(routes[1].props["data-route-model"], "qwen3.5:0.8b");
    assert.match(textOf(routes[1]), /Ollama \/ qwen3\.5:0\.8b/);
    const allLocal = findNodes(harness.tree, (node) => node.props && node.props["data-add-local-empty"] === "true");
    assert.equal(allLocal.length, 1);
    assert.match(textOf(allLocal[0]), /所有可用的本地模型都已在路由列表中/);
    assert.equal(saveButton().props.disabled, false);

    // Add the first DSH online model.
    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-add-dsh"] === "true").props.disabled,
      false,
    );
    findOne(harness.tree, (node) => node.props && node.props["data-add-dsh"] === "true").props.onClick();
    await waitFor(() => routeNodes(harness).length === 3);
    await waitFor(
      () =>
        findOne(harness.tree, (node) => node.props && node.props["data-add-dsh-model"] === "true").props.value ===
        "deepseek-reasoner",
    );
    routes = routeNodes(harness);
    assert.equal(routes[2].props["data-route-kind"], "dsh");
    assert.match(textOf(routes[2]), /DSH 在线/);
    assert.match(textOf(routes[2]), /DeepSeek \/ DeepSeek Chat/);
    modelSelect = findOne(harness.tree, (node) => node.props && node.props["data-add-dsh-model"] === "true");
    assert.deepEqual(
      findNodes(modelSelect, (node) => node.type === "option").map((node) => node.props.value),
      ["deepseek-reasoner"],
    );

    // Move the first local route down: [ollama, lmstudio, deepseek].
    findOne(routes[0], (node) => node.props && node.props["data-route-action"] === "down").props.onClick();
    await waitFor(
      () =>
        routeNodes(harness).map((node) => node.props["data-route-model"]).join(",") ===
        "qwen3.5:0.8b,gemma-4-12b-it-qat,deepseek-chat",
    );
    routes = routeNodes(harness);
    assert.deepEqual(routes.map((node) => node.props["data-route-kind"]), ["local", "local", "dsh"]);
    assert.equal(
      findOne(routes[0], (node) => node.props && node.props["data-route-action"] === "up").props.disabled,
      true,
    );
    assert.equal(
      findOne(routes[2], (node) => node.props && node.props["data-route-action"] === "down").props.disabled,
      true,
    );

    // Toggle webAssist on.
    findOne(harness.tree, (node) => node.props && node.props["data-web-assist"] === "true").props.onChange({
      target: { checked: true },
    });
    await waitFor(
      () =>
        findOne(harness.tree, (node) => node.props && node.props["data-web-assist-warning"] === "true").props[
          "data-web-assist-enabled"
        ] === "true",
    );
    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-web-assist"] === "true").props.checked,
      true,
    );

    // Save: POST then verification GET; optional fields on existing routes round-trip.
    assert.equal(saveButton().props.disabled, false);
    saveButton().props.onClick();
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "saved");
    assert.deepEqual(
      server.calls.map((call) => call.init.method),
      ["GET", "POST", "GET"],
    );
    const posted = JSON.parse(server.calls[1].init.body);
    assert.deepEqual(Object.keys(posted), ["routes", "webAssist"]);
    assert.equal(posted.webAssist, true);
    assert.deepEqual(posted.routes, [
      minimalLocalRoute({ provider: "ollama", api: "ollama", baseURL: "http://example.invalid:11434", model: "qwen3.5:0.8b" }),
      localRoute(),
      dshRoute(),
    ]);
    const notice = findOne(harness.tree, (node) => node.props && node.props["data-settings-notice"] !== undefined);
    assert.equal(notice.props["data-settings-notice"], "saved");
    assert.equal(textOf(notice), "设置已保存。");
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "false");
    assert.equal(saveButton().props.disabled, true);

    // Removing a route marks the draft dirty and clears the saved notice.
    findOne(routeNodes(harness)[0], (node) => node.props && node.props["data-route-action"] === "remove").props.onClick();
    await waitFor(() => routeNodes(harness).length === 2);
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "true");
    assert.equal(settingsRoot(harness).props["data-settings-state"], "ready");
    assert.equal(findNodes(harness.tree, (node) => node.props && node.props["data-settings-notice"] !== undefined).length, 0);

    // Reload discards the draft and brings back the saved routes from the Host.
    const callsBeforeReload = server.calls.length;
    reloadButton().props.onClick();
    await waitFor(
      () => routeNodes(harness).length === 3 && settingsRoot(harness).props["data-settings-dirty"] === "false",
    );
    assert.equal(settingsRoot(harness).props["data-settings-state"], "ready");
    assert.equal(server.calls.length, callsBeforeReload + 1);
    assert.equal(server.calls[server.calls.length - 1].init.method, "GET");
    assert.deepEqual(
      routeNodes(harness).map((node) => node.props["data-route-model"]),
      ["qwen3.5:0.8b", "gemma-4-12b-it-qat", "deepseek-chat"],
    );
  } finally {
    harness.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("settings UI: capability warnings disable DSH add/Save/webAssist ON; turning webAssist OFF still allowed", async () => {
  const server = harnessServer(
    { routes: [localRoute()], webAssist: true },
    { capabilities: { web: false, llm: false, configEditor: false } },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = server.fetchImpl;
  const en = (key) => internals.TEXT_EN[key] || key;
  const harness = createSettingsHarness(internals.SettingsPage, { t: en });
  try {
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "ready");
    assert.match(textOf(findOne(harness.tree, (node) => node.type === "h2")), /Reasoning translation settings/);

    const warnings = findNodes(
      harness.tree,
      (node) => node.props && node.props["data-capability-missing"] !== undefined,
    );
    assert.deepEqual(
      warnings.map((node) => node.props["data-capability-missing"]),
      ["web", "llm", "configEditor"],
    );
    assert.match(textOf(warnings[0]), /web search is unavailable/i);
    assert.match(textOf(warnings[1]), /LLM access is unavailable/i);
    assert.match(textOf(warnings[2]), /config editor is unavailable/i);

    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-add-dsh"] === "true").props.disabled,
      true,
      "DSH online add is disabled without llm capability",
    );

    // webAssist starts ON; with web=false it can be turned OFF, then cannot be turned back ON.
    let checkbox = findOne(harness.tree, (node) => node.props && node.props["data-web-assist"] === "true");
    assert.equal(checkbox.props.checked, true);
    assert.equal(checkbox.props.disabled, false);
    checkbox.props.onChange({ target: { checked: false } });
    await waitFor(() => settingsRoot(harness).props["data-settings-dirty"] === "true");
    checkbox = findOne(harness.tree, (node) => node.props && node.props["data-web-assist"] === "true");
    assert.equal(checkbox.props.checked, false);
    assert.equal(checkbox.props.disabled, true, "webAssist cannot be turned ON while web is unavailable");
    // Trying to enable anyway is ignored by the handler.
    checkbox.props.onChange({ target: { checked: true } });
    await new Promise((resolve) => setTimeout(resolve, 15));
    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-web-assist"] === "true").props.checked,
      false,
    );

    // Save is disabled while configEditor is unavailable, even when dirty.
    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true").props.disabled,
      true,
    );
    assert.equal(
      findOne(harness.tree, (node) => node.props && node.props["data-reload-settings"] === "true").props.disabled,
      false,
    );
    findOne(harness.tree, (node) => node.props && node.props["data-add-local"] === "true").props.onClick();
    await waitFor(() => routeNodes(harness).length === 2);
    const save = findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true");
    assert.equal(save.props.disabled, true);
    save.props.onClick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(server.calls.length, 1, "no POST is attempted without configEditor");
  } finally {
    harness.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("settings UI: failed save re-reads settings, preserves the draft and shows the error", async () => {
  const server = harnessServer(
    { routes: [localRoute()], webAssist: false },
    { onPost: () => jsonResponse(400, { ok: false, error: "INVALID_ROUTES" }) },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = server.fetchImpl;
  const harness = createSettingsHarness(internals.SettingsPage, { t: undefined });
  try {
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "ready");
    findOne(harness.tree, (node) => node.props && node.props["data-add-local"] === "true").props.onClick();
    await waitFor(() => routeNodes(harness).length === 2);
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "true");
    findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true").props.onClick();
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "save-error");
    // Definitive 4xx: one verification GET, no retries.
    assert.deepEqual(
      server.calls.map((call) => call.init.method),
      ["GET", "POST", "GET"],
    );
    assert.equal(routeNodes(harness).length, 2, "draft routes are preserved after failure");
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "true");
    const error = findOne(harness.tree, (node) => node.props && node.props["data-settings-error"] === "save");
    assert.equal(textOf(error), "保存设置失败 (INVALID_ROUTES)");
    const save = findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true");
    assert.equal(save.props.disabled, false, "dirty draft can be retried");
    assert.equal(findNodes(harness.tree, (node) => node.props && node.props["data-settings-notice"] !== undefined).length, 0);
  } finally {
    harness.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("settings UI: save applied despite a dropped/error POST shows the verified-saved notice", async () => {
  const server = harnessServer(
    { routes: [localRoute()], webAssist: false },
    {
      onPost: (body, state) => {
        // Simulate the save actually applying before the response is lost / rejected.
        state.routes = body.routes;
        state.webAssist = body.webAssist;
        return jsonResponse(400, { ok: false, error: "EHRM_DROPPED" });
      },
    },
  );
  const originalFetch = globalThis.fetch;
  globalThis.fetch = server.fetchImpl;
  const harness = createSettingsHarness(internals.SettingsPage, { t: undefined });
  try {
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "ready");
    findOne(harness.tree, (node) => node.props && node.props["data-add-local"] === "true").props.onClick();
    await waitFor(() => routeNodes(harness).length === 2);
    findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true").props.onClick();
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "saved");
    assert.deepEqual(
      server.calls.map((call) => call.init.method),
      ["GET", "POST", "GET"],
    );
    const notice = findOne(harness.tree, (node) => node.props && node.props["data-settings-notice"] !== undefined);
    assert.equal(notice.props["data-settings-notice"], "savedAfterRecovery");
    assert.equal(textOf(notice), "设置已保存。Host 热重载中断了响应，已重新读取并确认新设置生效。");
    assert.equal(routeNodes(harness).length, 2);
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "false");
    assert.equal(
      findNodes(harness.tree, (node) => node.props && node.props["data-settings-error"] === "save").length,
      0,
    );
  } finally {
    harness.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("settings UI: removing the last route blocks save with a localized validation error", async () => {
  const server = harnessServer({ routes: [localRoute()], webAssist: false });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = server.fetchImpl;
  const harness = createSettingsHarness(internals.SettingsPage, { t: undefined });
  try {
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "ready");
    findOne(routeNodes(harness)[0], (node) => node.props && node.props["data-route-action"] === "remove").props.onClick();
    await waitFor(() => routeNodes(harness).length === 0);
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "true");
    assert.match(
      textOf(findOne(harness.tree, (node) => node.props && node.props["data-routes-empty"] === "true")),
      /至少需要添加一条路由/,
    );
    const save = findOne(harness.tree, (node) => node.props && node.props["data-save-settings"] === "true");
    assert.equal(save.props.disabled, false, "the validation message is surfaced on save");
    save.props.onClick();
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "save-error");
    const error = findOne(harness.tree, (node) => node.props && node.props["data-settings-error"] === "save");
    assert.equal(textOf(error), "至少需要保留一条翻译路由。");
    assert.equal(server.calls.length, 1, "no POST is attempted for an empty route list");
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "true");
  } finally {
    harness.unmount();
    globalThis.fetch = originalFetch;
  }
});

test("settings UI: initial load failure shows the error and a reload button, then recovers", async () => {
  const server = harnessServer({ routes: [localRoute()], webAssist: false });
  let failFirstGet = true;
  const fetchImpl = async (url, init) => {
    if (failFirstGet && init && init.method === "GET") {
      failFirstGet = false;
      server.calls.push({ url, init });
      return jsonResponse(503, { ok: false, error: "STARTING" });
    }
    return server.fetchImpl(url, init);
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = fetchImpl;
  const harness = createSettingsHarness(internals.SettingsPage, { t: undefined });
  try {
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "load-error");
    const errorNode = findOne(harness.tree, (node) => node.props && node.props["data-settings-error"] === "load");
    assert.equal(errorNode.type, "p");
    assert.equal(textOf(errorNode), "载入设置失败 (STARTING)");
    assert.equal(settingsRoot(harness).props["aria-busy"], "false");
    const reload = findOne(harness.tree, (node) => node.props && node.props["data-reload-settings"] === "true");
    assert.equal(textOf(reload), "重新载入");
    assert.equal(routeNodes(harness).length, 0);
    // Reload recovers once the Host is ready.
    reload.props.onClick();
    await waitFor(() => settingsRoot(harness).props["data-settings-state"] === "ready");
    assert.equal(routeNodes(harness).length, 1);
    assert.equal(settingsRoot(harness).props["data-settings-dirty"], "false");
  } finally {
    harness.unmount();
    globalThis.fetch = originalFetch;
  }
});
