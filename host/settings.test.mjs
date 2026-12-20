// New-feature tests for dsh-cn-reason-local:
//   node --test host/settings.test.mjs
// Covers model selection/order settings, DSH online-provider routes and web assistance.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import * as host from './index.js';

const LOCAL_LM = {
  kind: 'local',
  provider: 'lmstudio',
  api: 'openai',
  baseURL: 'http://127.0.0.1:1234/v1',
  model: 'gemma-4-12b-it-qat',
};
const LOCAL_OLLAMA = {
  kind: 'local',
  provider: 'ollama',
  api: 'ollama',
  baseURL: 'http://127.0.0.1:11434',
  model: 'index-translate:9b',
  timeoutMs: 20000,
};
const DSH_ROUTE = {
  kind: 'dsh',
  provider: 'deepseek-account',
  model: 'deepseek-v4-flash',
};

function makeConfig(input = {}) {
  const { config, warnings } = host.normalizeConfig({
    routes: [LOCAL_LM, LOCAL_OLLAMA],
    ...input,
  });
  return { config, warnings };
}

/** Mock DSH LLM service that records prepareCall/stream options and yields scripted chunks. */
function mockLlm(script) {
  const calls = [];
  const llm = {
    calls,
    async prepareCall(controls, _signal, configure) {
      const callIndex = calls.length;
      const response = script(callIndex, controls);
      const modelInfo = response.modelInfo ?? {
        reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'high', name: 'High' }] },
      };
      const chosen = configure === undefined ? controls : configure(controls, modelInfo);
      const record = { controls, chosen, modelInfo, options: undefined };
      calls.push(record);
      return {
        config: { ...chosen },
        stream: async function* (options) {
          record.options = options;
          if (response.error !== undefined) throw response.error;
          const chunks = response.chunks ?? [
            { type: 'text-delta', index: 0, text: response.text ?? '服务器启动失败。' },
            { type: 'finish', reason: { kind: 'stop' } },
          ];
          for (const chunk of chunks) yield chunk;
        },
      };
    },
  };
  return llm;
}

/** DSH 0.3 passes the admitted Peer to route handlers as the third argument. */
const OWNER_PEER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) });

function listen(handler, peer = OWNER_PEER) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => handler(req, res, peer));
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

async function close(server) {
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
}

async function requestJson(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let body;
  try {
    body = text === '' ? undefined : JSON.parse(text);
  } catch {
    body = text;
  }
  return { status: response.status, body, headers: response.headers };
}

test('defaults: webAssist off, routes normal, DSH route normalizes without local fields', () => {
  const { config, warnings } = host.normalizeConfig(undefined);
  assert.deepEqual(warnings, []);
  assert.equal(config.webAssist, false);
  assert.equal(config.routes.every((route) => route.kind === 'local'), true);

  const dsh = host.normalizeConfig({
    routes: [
      DSH_ROUTE,
      { ...LOCAL_OLLAMA, apiKey: 'local-secret' },
    ],
  });
  assert.deepEqual(dsh.warnings, []);
  assert.equal(dsh.config.routes[0].kind, 'dsh');
  assert.equal(dsh.config.routes[0].provider, 'deepseek-account');
  assert.equal(dsh.config.routes[0].timeoutMs, host.DEFAULT_DSH_TIMEOUT_MS);
  assert.equal(dsh.config.routes[0].endpoint, undefined);
  assert.equal(dsh.config.routes[1].apiKey, 'local-secret');

  const mixed = host.normalizeConfig({ routes: [{ kind: 'dsh', provider: 'deepseek-account', model: 'deepseek-v4-flash', api: 'openai' }] });
  assert.equal(mixed.config.routes.length, 1);
  assert.ok(mixed.warnings.some((warning) => warning.includes('ignores api/baseURL/apiKey')));

  const rejected = host.normalizeConfig({ routes: [{ kind: 'dsh', provider: '', model: 'm' }, { kind: 'llm', provider: 'p', model: 'm' }] });
  assert.equal(rejected.config.routes.length, 1);
  assert.ok(rejected.warnings.some((warning) => warning.includes('DSH route needs a non-empty provider')));
});

test('settings save: preserves order and local apiKey, rejects unsafe/invalid settings', () => {
  const { config } = makeConfig({ routes: [{ ...LOCAL_LM, apiKey: 'local-secret' }, LOCAL_OLLAMA] });
  const saved = host.prepareSettingsSave({
    routes: [DSH_ROUTE, LOCAL_LM, { ...LOCAL_OLLAMA, timeoutMs: 22000 }],
    webAssist: true,
  }, config);
  assert.equal(saved.ok, true);
  assert.deepEqual(saved.routes.map((route) => route.kind), ['dsh', 'local', 'local']);
  assert.deepEqual(saved.routes[0], { ...DSH_ROUTE, timeoutMs: host.DEFAULT_DSH_TIMEOUT_MS, maxTokens: 4096, temperature: 0.1 });
  assert.equal(saved.routes[1].apiKey, 'local-secret', 'unchanged local route keeps its profile apiKey');
  assert.equal(saved.routes[2].timeoutMs, 22000);
  assert.equal(saved.webAssist, true);
  assert.equal(Object.hasOwn(saved.routes[1], 'endpoint'), false);

  const view = host.serializeSettingsConfig(config);
  assert.equal(view.webAssist, false);
  assert.equal(view.routes[1].apiKey, undefined);
  assert.equal(view.routes[1].baseURL, 'http://127.0.0.1:11434');

  assert.equal(host.prepareSettingsSave({ routes: [], webAssist: false }, config).ok, false);
  assert.equal(host.prepareSettingsSave({ routes: [LOCAL_LM], webAssist: 'yes' }, config).ok, false);
  assert.equal(host.prepareSettingsSave({ routes: [LOCAL_LM], webAssist: false, extra: 1 }, config).ok, false);
  assert.equal(host.prepareSettingsSave({ routes: [{ ...LOCAL_LM, baseURL: 'http://example.com/v1' }], webAssist: false }, config).ok, false);
  assert.equal(host.prepareSettingsSave({ routes: [{ ...LOCAL_LM, model: '' }], webAssist: false }, config).ok, false);
  assert.equal(host.prepareSettingsSave({ routes: [DSH_ROUTE], webAssist: false }, config).routes.length, 1);
});

test('DSH route: uses ctx.llm, chooses low reasoning and sends system+user messages', async () => {
  const { config } = makeConfig({ routes: [DSH_ROUTE] });
  const llm = mockLlm(() => ({ text: '服务器启动失败。' }));
  const result = await host.translateText('The server failed to start.', config, new AbortController().signal, undefined, { llm });
  assert.equal(result.ok, true);
  assert.equal(result.provider, 'deepseek-account');
  assert.equal(result.model, 'deepseek-v4-flash');
  assert.deepEqual(result.webAssist, { requested: false, used: false });
  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].chosen.reasoningEffort, 'off');
  const options = llm.calls[0].options;
  assert.equal(options.system, host.DEFAULT_SYSTEM_PROMPT);
  assert.deepEqual(options.messages, [{ role: 'user', content: [{ type: 'text', text: 'The server failed to start.' }] }]);
  assert.equal(options.maxTokens, 4096);
  assert.equal(options.temperature, 0.1);
});

test('DSH route: absent llm service fails only that route; finish errors become route failure', async () => {
  const { config } = makeConfig({ routes: [DSH_ROUTE] });
  const noLlm = await host.translateText('The server failed to start.', config, new AbortController().signal, undefined, {});
  assert.equal(noLlm.ok, false);
  assert.equal(noLlm.attempts[0].reason, 'llm_unavailable');

  const failing = mockLlm(() => ({
    chunks: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'RATE_LIMIT' } } }],
  }));
  const failed = await host.translateText('The server failed to start.', config, new AbortController().signal, undefined, { llm: failing });
  assert.equal(failed.ok, false);
  assert.equal(failed.attempts[0].reason, 'llm_error');
  assert.equal(failed.attempts[0].code, 'RATE_LIMIT');

  const order = mockLlm((index) => (index === 0
    ? { chunks: [{ type: 'finish', reason: { kind: 'error', failure: { code: 'MISSING_CREDENTIAL' } } }] }
    : { text: '第二路由的译文。' }));
  const fallbackConfig = makeConfig({ routes: [DSH_ROUTE, { ...DSH_ROUTE, model: 'deepseek-v4' }] }).config;
  const fallback = await host.translateText('The server failed to start.', fallbackConfig, new AbortController().signal, undefined, { llm: order });
  assert.equal(fallback.ok, true);
  assert.equal(fallback.attempts.length, 1);
  assert.equal(fallback.attempts[0].code, 'MISSING_CREDENTIAL');
  assert.equal(order.calls.length, 2);
});

test('DSH route: inline think blocks are stripped, unmatched tags and max-tokens fail safely', async () => {
  const { config } = makeConfig({ routes: [DSH_ROUTE] });
  const signal = new AbortController().signal;

  const paired = await host.translateText('The server failed to start.', config, signal, undefined, {
    llm: mockLlm(() => ({ text: '<think>hidden chain of thought</think>服务器启动失败。' })),
  });
  assert.equal(paired.ok, true);
  assert.equal(paired.text, '服务器启动失败。');

  const onlyThink = await host.translateText('The server failed to start.', config, signal, undefined, {
    llm: mockLlm(() => ({ text: '<think>only hidden reasoning</think>' })),
  });
  assert.equal(onlyThink.ok, false);
  assert.equal(onlyThink.attempts[0].reason, 'think_tag');

  const unmatched = await host.translateText('The server failed to start.', config, signal, undefined, {
    llm: mockLlm(() => ({ text: '<think>服务器启动失败。' })),
  });
  assert.equal(unmatched.ok, false);
  assert.equal(unmatched.attempts[0].reason, 'think_tag');

  const maxTokens = await host.translateText('The server failed to start.', config, signal, undefined, {
    llm: mockLlm(() => ({
      chunks: [{ type: 'finish', reason: { kind: 'max-tokens' } }],
      text: '服务器启动失败。',
    })),
  });
  assert.equal(maxTokens.ok, false);
  assert.equal(maxTokens.attempts[0].reason, 'truncated');

  assert.equal(host.stripInlineThinkBlocks('<think>abc</think>中文'), '中文');
  assert.equal(host.stripInlineThinkBlocks('<think>abc'), null);
  assert.equal(host.stripInlineThinkBlocks(''), null);
});

test('request: optional sessionId is validated and never changes the target language', () => {
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello"}'), { text: 'hello', targetLanguage: 'zh-CN' });
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello","sessionId":" session-1 "}'), {
    text: 'hello',
    targetLanguage: 'zh-CN',
    sessionId: 'session-1',
  });
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello","sessionId":""}'), { text: 'hello', targetLanguage: 'zh-CN' });
  for (const bad of [
    '{"text":"hello","sessionId":123}',
    '{"text":"hello","sessionId":null}',
    '{"text":"hello","sessionId":"bad\\nline"}',
    `{"text":"hello","sessionId":"${'x'.repeat(257)}"}`,
  ]) {
    assert.equal(host.parseTranslateRequest(bad), null, bad);
  }
});

test('web assist: runs inside the live session agent as DSH initiator when available', async () => {
  const text = 'The `multipart` handler hits a Network Error in config/default.yml when the request body limit is exceeded.';
  const { config } = makeConfig({ routes: [DSH_ROUTE], webAssist: true });
  const llm = mockLlm(() => ({ text: '当请求体超过限制时，`multipart` 处理器会在 config/default.yml 中遇到 Network Error。' }));
  const agent = { id: 'agent-test' };
  let active = null;
  const lookedUp = [];
  const agents = {
    get(id) {
      lookedUp.push(id);
      return agent;
    },
    async withInitiator(incoming, operation) {
      active = incoming;
      try {
        return await operation();
      } finally {
        active = null;
      }
    },
  };
  let sawInitiator = null;
  let hasCurrentInitiator = false;
  const web = {
    async search() {
      sawInitiator = active;
      return { content: 'Reference about multipart handling.', sources: [{ url: 'https://example.com/docs', title: 'Docs', snippet: 'Multipart reference.' }] };
    },
  };
  const result = await host.translateText(text, config, new AbortController().signal, undefined, {
    llm,
    web,
    agents,
    sessionId: 'session-test',
  });
  assert.equal(result.ok, true);
  assert.equal(result.webAssist.used, true);
  assert.deepEqual(lookedUp, ['session-test']);
  assert.equal(sawInitiator, agent, 'search must execute inside agents.withInitiator');
  assert.equal(active, null);
  assert.equal(hasCurrentInitiator, false);

  // No session id: search still runs for API-key-backed providers, without an initiator.
  const noSession = await host.translateText(text, config, new AbortController().signal, undefined, { llm: mockLlm(() => ({ text: '原文译文。' })), web });
  assert.equal(noSession.ok, true);
  assert.equal(noSession.webAssist.used, true);
});

test('web assist: searched keywords and untrusted context reach the prompt only when enabled', async () => {
  const text = 'The `multipart` handler hits a Network Error in config/default.yml when the request body limit is exceeded.';
  const { config } = makeConfig({ routes: [DSH_ROUTE], webAssist: true });
  const llm = mockLlm(() => ({ text: '当请求体超过限制时，`multipart` 处理器会在 config/default.yml 中遇到 Network Error。' }));
  const searches = [];
  const web = {
    async search(request) {
      searches.push(request);
      return {
        content: 'Some external answer about multipart request body limits.',
        sources: [{ url: 'https://example.com/docs', title: 'Example docs', snippet: 'Example snippet about multipart.' }],
      };
    },
  };
  const result = await host.translateText(text, config, new AbortController().signal, undefined, { llm, web });
  assert.equal(result.ok, true);
  assert.equal(result.webAssist.requested, true);
  assert.equal(result.webAssist.used, true);
  assert.ok(searches.length >= 1);
  for (const search of searches) {
    assert.equal(search.maxResults, host.WEB_ASSIST_MAX_RESULTS);
    assert.ok(search.query.length > 0 && search.query.length <= 200);
  }
  const system = llm.calls[0].options.system;
  assert.ok(system.startsWith(`${host.DEFAULT_SYSTEM_PROMPT}\n\n`), 'retrieval context is appended to the normal translation prompt');
  assert.ok(system.length > host.DEFAULT_SYSTEM_PROMPT.length + 50);

  const noWebConfig = makeConfig({ routes: [DSH_ROUTE], webAssist: false }).config;
  const llm2 = mockLlm(() => ({ text: '原文译文。' }));
  let called = 0;
  const web2 = { async search() { called += 1; return { sources: [] }; } };
  const disabled = await host.translateText(text, noWebConfig, new AbortController().signal, undefined, { llm: llm2, web: web2 });
  assert.equal(disabled.ok, true);
  assert.equal(called, 0);
  assert.equal(disabled.webAssist.used, false);

  const llm3 = mockLlm(() => ({ text: '原文译文。' }));
  const failingWeb = { async search() { throw new Error('WEB_PROVIDER_UNAVAILABLE'); } };
  const unavailable = await host.translateText(text, config, new AbortController().signal, undefined, { llm: llm3, web: failingWeb });
  assert.equal(unavailable.ok, true, 'web failure falls back to plain translation');
  assert.equal(unavailable.webAssist.used, false);
});

test('settings HTTP: GET shape/capabilities, POST validation + persistence through editor, owner Peer fence', async () => {
  const currentRaw = {
    totalTimeoutMs: 40000,
    webAssist: false,
    routes: [{ provider: 'lmstudio', api: 'openai', baseURL: 'http://127.0.0.1:1234/v1', model: 'gemma-4-12b-it-qat' }],
  };
  const { config } = makeConfig({ routes: currentRaw.routes });
  const fakeEntry = { options: { id: 'cn-reason-local' } };
  let saved;
  const editor = {
    async edit(entry, change) {
      assert.equal(entry, fakeEntry);
      saved = change(currentRaw);
    },
  };
  const fakeLlm = { prepareCall() {}, stream() {} };
  const fakeWeb = { search() {} };
  const discoverLocal = async () => [{ provider: 'ollama', label: 'Ollama', api: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'index-translate:9b' }];
  const discoverDsh = async () => [{ provider: 'deepseek-account', displayName: 'DeepSeek Account', models: [{ id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash' }] }];
  const deps = {
    getLlm: () => fakeLlm,
    getWeb: () => fakeWeb,
    getConfigEditor: () => editor,
    getEntry: () => fakeEntry,
    discoverLocalModels: discoverLocal,
    discoverDshModels: discoverDsh,
  };
  const handler = host.createSettingsHandler(config, deps);
  const { server, port } = await listen(handler);
  try {
    const base = `http://127.0.0.1:${port}${host.SETTINGS_PATH}`;
    const got = await requestJson(base);
    assert.equal(got.status, 200);
    assert.equal(got.body.ok, true);
    assert.equal(got.body.config.routes.length, 1);
    assert.equal(got.body.config.routes[0].apiKey, undefined);
    assert.equal(got.body.available.local[0].model, 'index-translate:9b');
    assert.equal(got.body.available.dsh[0].provider, 'deepseek-account');
    assert.deepEqual(got.body.capabilities, { web: true, llm: true, configEditor: true });

    const post = await requestJson(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        routes: [DSH_ROUTE, { ...LOCAL_OLLAMA, timeoutMs: 26000 }],
        webAssist: true,
      }),
    });
    assert.equal(post.status, 200);
    assert.equal(post.body.ok, true);
    assert.equal(saved.webAssist, true);
    assert.equal(saved.routes.length, 2);
    assert.equal(saved.routes[0].kind, 'dsh');
    assert.equal(saved.routes[1].kind, 'local');
    assert.equal(saved.routes[1].timeoutMs, 26000);

    const invalid = await requestJson(base, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ routes: [LOCAL_LM], webAssist: false, unexpected: true }),
    });
    assert.equal(invalid.status, 400);
    assert.equal(invalid.body.ok, false);

    const wrongType = await requestJson(base, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: '{}',
    });
    assert.equal(wrongType.status, 415);
  } finally {
    await close(server);
  }

  const deniedHandler = host.createSettingsHandler(config, deps);
  const denied = await listen(deniedHandler, null);
  try {
    const got = await requestJson(`http://127.0.0.1:${denied.port}${host.SETTINGS_PATH}`);
    assert.equal(got.status, 403, 'missing Peer is rejected');
    const post = await requestJson(`http://127.0.0.1:${denied.port}${host.SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(post.status, 403);
  } finally {
    await close(denied.server);
  }

  const otherHandler = host.createSettingsHandler(config, deps);
  const other = await listen(otherHandler, { principal: { kind: 'other' } });
  try {
    const got = await requestJson(`http://127.0.0.1:${other.port}${host.SETTINGS_PATH}`);
    assert.equal(got.status, 403, 'non-owner Peer is rejected');
  } finally {
    await close(other.server);
  }

  const noEditorHandler = host.createSettingsHandler(config, {
    ...deps,
    getConfigEditor: () => undefined,
    getEntry: () => undefined,
  });
  const noEditor = await listen(noEditorHandler);
  try {
    const got = await requestJson(`http://127.0.0.1:${noEditor.port}${host.SETTINGS_PATH}`);
    assert.equal(got.status, 200);
    assert.equal(got.body.capabilities.configEditor, false);
    const post = await requestJson(`http://127.0.0.1:${noEditor.port}${host.SETTINGS_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ routes: [LOCAL_LM], webAssist: false }),
    });
    assert.equal(post.status, 503);
  } finally {
    await close(noEditor.server);
  }
});
