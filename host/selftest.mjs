/**
 * dsh-cn-reason-local — Host self-test.
 *
 * Runs with plain Node (no dependencies):
 *   node host/selftest.mjs
 *
 * Covers:
 *  - pure config/endpoint/request/output helpers;
 *  - the real HTTP route handler behind a mock `ctx.webServer` + DSH 0.3 Peer,
 *    with mock loopback upstreams simulating LM Studio (`/v1/chat/completions`,
 *    `/v1/models`) and Ollama (`/api/chat`, `/api/tags`);
 *  - the real local chain against LM Studio / Ollama when they are reachable.
 *
 * The tests only ever talk to loopback. Mock provider bodies are synthetic.
 */

import assert from 'node:assert/strict';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import * as host from './index.js';

const ROUTE = host.ROUTE_PATH;
const EN = 'Let me think about this. The user asks why the build fails on Windows. First, I should check whether the path contains a trailing backslash, because Node treats it as an escape in some shells. Second, the cache directory may be locked by another process. Therefore the safest fix is to quote the path and retry.';
const ZH = '让我想想。用户问为什么在 Windows 上构建失败。首先，我应该检查路径是否以反斜杠结尾，因为 Node 在某些 shell 中会把它当作转义字符。其次，缓存目录可能被另一个进程锁定。因此最安全的做法是给路径加引号后重试。';
const ZH_SHORT = '这是模拟的中文译文。';
const MOCK_MODEL_LM = 'test-lmstudio';
const MOCK_MODEL_OL = 'test-ollama';

// ---------------------------------------------------------------------------
// Tiny test runner
// ---------------------------------------------------------------------------

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}
function skip(reason) {
  const error = new Error(reason);
  error.skip = true;
  throw error;
}

// ---------------------------------------------------------------------------
// Mock upstream provider (serves both OpenAI-compatible and Ollama shapes)
// ---------------------------------------------------------------------------

function sendRaw(res, status, body, headers = {}) {
  if (res.writableEnded || res.destroyed) return;
  try {
    res.writeHead(status, { 'content-type': 'application/json', ...headers });
    res.end(body);
  } catch {}
}

function createMock(model) {
  const state = {
    model,
    requests: [],
    aborted: 0,
    chat: { mode: 'ok', content: ZH, status: 500, delayMs: 0, location: '', size: 8000 },
    probe: { mode: 'ok', status: 503, delayMs: 0, models: [model] },
  };
  const server = http.createServer((req, res) => {
    res.on('close', () => {
      if (!res.writableEnded) state.aborted += 1;
    });
    const url = new URL(req.url, 'http://127.0.0.1');
    const record = { method: req.method, path: url.pathname, headers: req.headers, json: undefined, raw: undefined, at: Date.now() };
    state.requests.push(record);

    if (req.method === 'GET') {
      const respondProbe = () => {
        if (res.destroyed || res.writableEnded) return;
        const probe = state.probe;
        if (probe.mode === 'timeout') return; // hold the connection open
        if (probe.mode === 'status') {
          sendRaw(res, probe.status, '{}');
          return;
        }
        if (probe.mode === 'invalid-json') {
          sendRaw(res, 200, 'not json');
          return;
        }
        const models = probe.mode === 'missing-model' ? ['some-other-model'] : probe.models;
        const payload = url.pathname.includes('/api/tags')
          ? { models: models.map((name) => ({ name, model: name, size: 1 })) }
          : { object: 'list', data: models.map((id) => ({ id, object: 'model', owned_by: 'test' })) };
        sendRaw(res, 200, JSON.stringify(payload));
      };
      if (state.probe.delayMs > 0) {
        setTimeout(respondProbe, state.probe.delayMs).unref?.();
      } else {
        respondProbe();
      }
      return;
    }

    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
    });
    req.on('end', () => {
      try {
        record.json = JSON.parse(raw);
      } catch {
        record.raw = raw;
      }
      const respondChat = () => {
        if (res.destroyed || res.writableEnded) return;
        const chat = state.chat;
        const isOllama = url.pathname === '/api/chat';
        const ok = (content) => {
          if (isOllama) {
            sendRaw(res, 200, JSON.stringify({ model: state.model, message: { role: 'assistant', content }, done: true, done_reason: 'stop' }));
          } else {
            sendRaw(res, 200, JSON.stringify({ id: 'mock', object: 'chat.completion', model: state.model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }] }));
          }
        };
        switch (chat.mode) {
          case 'ok':
            ok(chat.content);
            break;
          case 'status':
            sendRaw(res, chat.status, '{"error":"mock provider secret body"}');
            break;
          case 'invalid-json':
            sendRaw(res, 200, '<not-json>');
            break;
          case 'empty':
            ok('   ');
            break;
          case 'think':
            ok('<think>hidden reasoning</think>这是中文译文。');
            break;
          case 'english':
            ok(chat.content === ZH ? 'This output is still English and was not translated.' : chat.content);
            break;
          case 'truncated':
            if (isOllama) {
              sendRaw(res, 200, JSON.stringify({ model: state.model, message: { role: 'assistant', content: '这是被截断的译文' }, done: true, done_reason: 'length' }));
            } else {
              sendRaw(res, 200, JSON.stringify({ choices: [{ message: { role: 'assistant', content: '这是被截断的译文' }, finish_reason: 'length' }] }));
            }
            break;
          case 'invalid-shape':
            sendRaw(res, 200, '{"nope":true}');
            break;
          case 'redirect':
            sendRaw(res, 302, '', { location: chat.location });
            break;
          case 'huge':
            ok('x'.repeat(chat.size));
            break;
          default:
            ok(chat.content);
        }
      };
      if (state.chat.delayMs > 0) {
        setTimeout(respondChat, state.chat.delayMs).unref?.();
      } else {
        respondChat();
      }
    });
  });
  return {
    state,
    server,
    async start() {
      const port = await listen(server);
      return { port, base: `http://127.0.0.1:${port}` };
    },
  };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

async function closeServer(server) {
  try {
    server.closeAllConnections?.();
  } catch {}
  await new Promise((resolve) => {
    try {
      server.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

async function freePort() {
  const probe = http.createServer();
  const port = await listen(probe);
  await closeServer(probe);
  return port;
}

/** Minimal DSH 0.3 Peer supplied to route handlers after WebServer admission. */
const OWNER_PEER = Object.freeze({ principal: Object.freeze({ kind: 'owner' }) });

/**
 * Start a real HTTP server backed by the plugin's registered route handler,
 * using a minimal mock of Cordis `ctx.webServer` / `ctx.logger`.
 *
 * DSH 0.3 passes the admitted Peer as the handler's third argument. By default
 * this harness passes an owner Peer; `options.peerFor(req)` can return another
 * Peer (or undefined) to exercise the handler's owner-only fence.
 */
async function startPlugin(configOverrides, options = {}) {
  const logs = [];
  const routes = [];
  const peerFor = typeof options.peerFor === 'function'
    ? options.peerFor
    : () => (Object.prototype.hasOwnProperty.call(options, 'peer') ? options.peer : OWNER_PEER);
  const ctx = {
    webServer: {
      register(route) {
        routes.push(route);
        return () => {
          const index = routes.indexOf(route);
          if (index >= 0) routes.splice(index, 1);
        };
      },
    },
    effect(fn) {
      return fn();
    },
    logger: {
      warn: (...args) => logs.push(args.map(String).join(' ')),
    },
  };
  host.apply(ctx, configOverrides);
  const route = routes[0];
  const server = http.createServer((req, res) => {
    let pathname = '';
    try {
      pathname = new URL(req.url, 'http://localhost').pathname;
    } catch {}
    if (route !== undefined && pathname === route.path) {
      Promise.resolve(route.handler(req, res, peerFor(req))).catch(() => {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end();
        }
      });
      return;
    }
    res.statusCode = 404;
    res.end();
  });
  const port = await listen(server);
  const base = `http://127.0.0.1:${port}`;
  return {
    base,
    url: `${base}${ROUTE}`,
    logs,
    routes,
    ctx,
    async close() {
      await closeServer(server);
    },
  };
}

async function call(plugin, { method = 'POST', headers = {}, body, timeoutMs = 15000 } = {}) {
  const init = {
    method,
    headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) init.body = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(plugin.url, init);
  const text = await res.text();
  let json;
  try {
    json = text === '' ? undefined : JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: res.status, headers: res.headers, text, json };
}

function makeMockConfig(lmPort, olPort, options = {}) {
  const { lmTimeoutMs = 600, olTimeoutMs = 600, ...rest } = options;
  return {
    timeoutMs: 600,
    totalTimeoutMs: 5000,
    probe: { timeoutMs: 300, cacheTtlMs: 1000, checkModel: true },
    checkTranslation: true,
    logFailures: false,
    verbose: false,
    routes: [
      { provider: 'lmstudio', api: 'openai', baseURL: `http://127.0.0.1:${lmPort}/v1`, model: MOCK_MODEL_LM, timeoutMs: lmTimeoutMs },
      { provider: 'ollama', api: 'ollama', baseURL: `http://127.0.0.1:${olPort}`, model: MOCK_MODEL_OL, timeoutMs: olTimeoutMs },
    ],
    ...rest,
  };
}

/** Run a body with a fresh LM Studio-shaped and Ollama-shaped mock upstream. */
async function withMocks(fn) {
  const lm = createMock(MOCK_MODEL_LM);
  const ol = createMock(MOCK_MODEL_OL);
  const lmInfo = await lm.start();
  const olInfo = await ol.start();
  try {
    return await fn({ lm, ol, lmInfo, olInfo });
  } finally {
    await closeServer(lm.server);
    await closeServer(ol.server);
  }
}

async function withPlugin(config, fn, options = {}) {
  const plugin = await startPlugin(config, options);
  try {
    return await fn(plugin);
  } finally {
    await plugin.close();
  }
}

const posts = (mock) => mock.state.requests.filter((r) => r.method === 'POST');
const gets = (mock) => mock.state.requests.filter((r) => r.method === 'GET');
const lastPost = (mock) => posts(mock).at(-1);

async function waitFor(predicate, timeoutMs = 1500, stepMs = 25) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await delay(stepMs);
  }
  return predicate();
}

// ===========================================================================
// Pure helper tests
// ===========================================================================

test('defaults: 2-route small-model chain, budgets and probe settings', () => {
  const { config, warnings } = host.normalizeConfig(undefined);
  assert.deepEqual(warnings, []);
  assert.equal(config.enabled, true);
  assert.equal(config.routes.length, 2);
  assert.deepEqual(config.routes.map((r) => [r.provider, r.model]), [
    ['lmstudio', 'gemma-4-12b-it-qat'],
    ['ollama', 'qwen3.5:0.8b'],
  ]);
  assert.equal(config.routes[0].endpoint, 'http://127.0.0.1:1234/v1/chat/completions');
  assert.equal(config.routes[0].probeURL, 'http://127.0.0.1:1234/v1/models');
  assert.equal(config.routes[0].timeoutMs, 15000);
  assert.equal(config.routes[0].apiKey, 'lm-studio');
  assert.equal(config.routes[0].reasoningEffort, 'none', 'LM Studio/OpenAI routes must disable thinking via reasoning_effort');
  assert.equal(config.routes[1].endpoint, 'http://127.0.0.1:11434/api/chat');
  assert.equal(config.routes[1].probeURL, 'http://127.0.0.1:11434/api/tags');
  assert.equal(config.routes[1].timeoutMs, 15000);
  assert.equal(config.routes[1].apiKey, '');
  assert.equal(config.routes[1].reasoningEffort, '');
  assert.equal(config.routes.some((r) => r.model === 'qwen3.8:27b'), false, '27B must not be in the default chain');
  assert.equal(config.timeoutMs, 15000);
  assert.equal(config.totalTimeoutMs, 40000);
  assert.equal(config.maxTextChars, 8000);
  assert.equal(config.maxOutputTokens, 4096);
  assert.equal(config.numCtx, 8192);
  assert.equal(config.maxResponseBytes, 2 * 1024 * 1024);
  assert.deepEqual(config.probe, { enabled: true, timeoutMs: 1200, cacheTtlMs: 8000, checkModel: true });
  assert.equal(config.checkTranslation, true);
  assert.equal(config.logFailures, true);
  assert.equal(config.verbose, false);
  assert.match(host.DEFAULT_SYSTEM_PROMPT, /简体中文/);
  assert.match(host.DEFAULT_SYSTEM_PROMPT, /只输出译文/);
});

test('endpoint safety: loopback only, no credentials/query/fragment, no redirects implied', () => {
  for (const good of [
    'http://127.0.0.1:11434/api/chat',
    'http://127.0.0.1:1234/v1/models',
    'http://localhost:1234/v1/models',
    'http://[::1]:11434/api/tags',
    'https://127.0.0.1:8443/v1/models',
  ]) {
    assert.equal(host.isLoopbackEndpoint(good), true, good);
  }
  for (const bad of [
    'http://example.com/v1/models',
    'https://api.openai.com/v1/models',
    'http://10.0.0.5:11434/api/tags',
    'http://192.168.1.20:1234/v1/models',
    'http://127.0.0.1.evil.example:1234/v1/models',
    'http://127.0.0.1:1234@evil.example/v1/models',
    'http://user:pass@127.0.0.1:1234/v1/models',
    'http://127.0.0.1:1234/v1/models?x=1',
    'http://127.0.0.1:1234/v1/models#frag',
    'file:///C:/models',
    'ftp://127.0.0.1/models',
    'not a url',
    '',
    null,
    42,
  ]) {
    assert.equal(host.isLoopbackEndpoint(bad), false, String(bad));
  }
});

test('resolveEndpoint: OpenAI base and Ollama origin, including full-endpoint forms', () => {
  assert.equal(host.resolveEndpoint('openai', 'http://127.0.0.1:1234/v1'), 'http://127.0.0.1:1234/v1/chat/completions');
  assert.equal(host.resolveEndpoint('openai', 'http://127.0.0.1:1234/v1/'), 'http://127.0.0.1:1234/v1/chat/completions');
  assert.equal(host.resolveEndpoint('openai', 'http://127.0.0.1:1234/v1/chat/completions'), 'http://127.0.0.1:1234/v1/chat/completions');
  assert.equal(host.resolveEndpoint('ollama', 'http://127.0.0.1:11434'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(host.resolveEndpoint('ollama', 'http://127.0.0.1:11434/'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(host.resolveEndpoint('ollama', 'http://127.0.0.1:11434/v1'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(host.resolveEndpoint('ollama', 'http://127.0.0.1:11434/api/chat'), 'http://127.0.0.1:11434/api/chat');
  assert.equal(host.resolveEndpoint('ollama', 'http://127.0.0.1:11434/ollama'), 'http://127.0.0.1:11434/ollama/api/chat');
  assert.equal(host.resolveEndpoint('openai', 'http://example.com/v1'), null);
  assert.equal(host.resolveEndpoint('ollama', 'http://example.com'), null);
  assert.equal(host.resolveEndpoint('openai', 'http://127.0.0.1.evil.example/v1'), null);
  assert.equal(host.resolveEndpoint('openai', 'http://user:pass@127.0.0.1:1234/v1'), null);
  assert.equal(host.resolveEndpoint('wat', 'http://127.0.0.1:1234'), null);
  assert.equal(host.resolveEndpoint('openai', ''), null);

  assert.equal(host.probeEndpoint('openai', 'http://127.0.0.1:1234/v1/chat/completions'), 'http://127.0.0.1:1234/v1/models');
  assert.equal(host.probeEndpoint('ollama', 'http://127.0.0.1:11434/api/chat'), 'http://127.0.0.1:11434/api/tags');
  assert.equal(host.probeEndpoint('ollama', 'http://127.0.0.1:11434/ollama/api/chat'), 'http://127.0.0.1:11434/ollama/api/tags');
  assert.equal(host.probeEndpoint('openai', 'http://example.com/v1/chat/completions'), null);
  assert.equal(host.probeEndpoint('openai', 'http://127.0.0.1:1234/v1/responses'), null);
});

test('config normalization: 27B opt-in example, probe overrides, warnings, route filtering', () => {
  const example = {
    totalTimeoutMs: 40000,
    timeoutMs: 15000,
    routes: [
      { provider: 'lmstudio', api: 'openai', baseURL: 'http://127.0.0.1:1234/v1', model: 'gemma-4-12b-it-qat', timeoutMs: 15000 },
      { provider: 'ollama', api: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'qwen3.5:0.8b', timeoutMs: 15000 },
      { provider: 'ollama', api: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'qwen3.8:27b', timeoutMs: 25000 },
    ],
  };
  const { config, warnings } = host.normalizeConfig(example);
  assert.deepEqual(warnings, []);
  assert.deepEqual(config.routes.map((r) => r.model), ['gemma-4-12b-it-qat', 'qwen3.5:0.8b', 'qwen3.8:27b']);
  assert.equal(config.routes[2].timeoutMs, 25000);
  assert.equal(config.routes[2].probeURL, 'http://127.0.0.1:11434/api/tags');
  assert.equal(config.routes[0].api, 'openai');
  assert.equal(config.routes[2].api, 'ollama');

  const fallback = host.normalizeConfig({
    routes: [
      { provider: 'lmstudio', baseURL: 'http://127.0.0.1:1234/v1', model: 'm1' },
      { provider: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'm2' },
      { provider: 'ollama', api: 'ollama', baseURL: 'http://127.0.0.1:11434', model: '' },
      { provider: 'ollama', api: 'ollama', baseURL: 'http://example.com', model: 'm3' },
      { provider: 'ollama', api: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'm4', apiKey: 'bad\r\nkey' },
      'not-an-object',
    ],
  });
  assert.deepEqual(fallback.config.routes.map((r) => r.model), ['m1', 'm2']);
  assert.equal(fallback.config.routes[0].api, 'openai');
  assert.equal(fallback.config.routes[0].reasoningEffort, 'none');
  assert.equal(fallback.config.routes[1].api, 'ollama');
  assert.equal(fallback.config.routes[1].reasoningEffort, '');
  assert.ok(fallback.warnings.some((w) => w.includes('routes[2]') && w.includes('model')));
  assert.ok(fallback.warnings.some((w) => w.includes('routes[3]') && w.includes('loopback')));
  assert.ok(fallback.warnings.some((w) => w.includes('routes[4]') && w.includes('apiKey')));
  assert.ok(fallback.warnings.some((w) => w.includes('routes[5]') && w.includes('object')));

  const invalid = host.normalizeConfig({
    enabled: 'yes',
    maxTextChars: -1,
    totalTimeoutMs: 5,
    probe: { enabled: false, timeoutMs: 999999, cacheTtlMs: -1, checkModel: 'no', bogus: true },
    systemPrompt: '',
    routes: 'nope',
    unknownTop: 1,
  });
  assert.equal(invalid.config.enabled, true);
  assert.equal(invalid.config.maxTextChars, 8000);
  assert.equal(invalid.config.totalTimeoutMs, 40000);
  assert.equal(invalid.config.systemPrompt, host.DEFAULT_SYSTEM_PROMPT);
  assert.equal(invalid.config.probe.enabled, false);
  assert.equal(invalid.config.probe.timeoutMs, 1200);
  assert.equal(invalid.config.probe.cacheTtlMs, 8000);
  assert.equal(invalid.config.probe.checkModel, true);
  assert.equal(invalid.config.routes.length, 2, 'invalid routes fall back to defaults');
  assert.ok(invalid.warnings.some((w) => w.includes('unknownTop')));
  assert.ok(invalid.warnings.some((w) => w.includes('probe.bogus')));

  const nonLoopback = host.normalizeConfig({
    routes: [{ provider: 'ollama', api: 'ollama', baseURL: 'http://192.168.1.9:11434', model: 'm' }],
  });
  assert.deepEqual(nonLoopback.config.routes, []);
  assert.ok(nonLoopback.warnings.some((w) => w.includes('no usable route')));

  const probeFalse = host.normalizeConfig({ probe: false });
  assert.equal(probeFalse.config.probe.enabled, false);
});

test('request parsing: text/targetLanguage validation', () => {
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello"}'), { text: 'hello', targetLanguage: 'zh-CN' });
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello","targetLanguage":"zh"}'), { text: 'hello', targetLanguage: 'zh-CN' });
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello","targetLanguage":"zh-Hans"}'), { text: 'hello', targetLanguage: 'zh-CN' });
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello","targetLanguage":"zh_CN"}'), { text: 'hello', targetLanguage: 'zh-CN' });
  assert.deepEqual(host.parseTranslateRequest('{"text":"hello","targetLanguage":""}'), { text: 'hello', targetLanguage: 'zh-CN' });
  for (const bad of [
    'not json',
    '[]',
    'null',
    '"text"',
    '{}',
    '{"text":123}',
    '{"text":null}',
    '{"text":"x","targetLanguage":123}',
    '{"text":"x","targetLanguage":"en"}',
    '{"text":"x","targetLanguage":"zh-TW"}',
    '{"text":"x","targetLanguage":"zh-Hant"}',
  ]) {
    assert.equal(host.parseTranslateRequest(bad), null, bad);
  }
});

test('output checks: CJK heuristic, think tags, content extraction', () => {
  assert.equal(host.hasThinkTag('<think>abc</think>中文'), true);
  assert.equal(host.hasThinkTag('中文 <Think>abc'), true);
  assert.equal(host.hasThinkTag('中文译文'), false);

  assert.equal(host.passesTranslationCheck(EN, ZH), true);
  assert.equal(host.passesTranslationCheck(EN, ZH_SHORT), true);
  assert.equal(host.passesTranslationCheck(EN, 'This is still English and not translated at all.'), false);
  assert.equal(host.passesTranslationCheck('short hi', 'short hi'), true, 'too little Latin input to judge');
  assert.equal(host.passesTranslationCheck('这是一段已经很长的中文输入，不需要额外判断它是否有英文。', '这是一段中文输出。'), true);
  assert.equal(host.passesTranslationCheck(`${EN} ${'more English words '.repeat(5)}`, 'This is mostly English output with 中文.'), false);
  assert.equal(host.countCjk('abc中文123'), 2);

  assert.equal(host.extractOpenAiContent({ choices: [{ message: { content: 'abc' } }] }), 'abc');
  assert.equal(host.extractOpenAiContent({ choices: [{ message: { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] } }] }), 'ab');
  assert.equal(host.extractOpenAiContent({ choices: [{ message: {} }] }), undefined);
  assert.equal(host.extractOpenAiContent({ choices: [] }), undefined);
  assert.equal(host.extractOpenAiContent(null), undefined);
  assert.equal(host.extractOllamaContent({ message: { content: 'abc' } }), 'abc');
  assert.equal(host.extractOllamaContent({ message: {} }), undefined);
  assert.equal(host.extractOllamaContent({}), undefined);
});

test('upstream request shape: system prompt + user text, API-specific controls', () => {
  const { config } = host.normalizeConfig(undefined);
  const [lm, ollama] = config.routes;
  const text = 'Please translate me.';
  const a = host.buildUpstreamRequest(lm, text, config);
  assert.equal(a.headers['content-type'], 'application/json');
  assert.equal(a.headers.authorization, 'Bearer lm-studio');
  assert.equal(a.body.model, 'gemma-4-12b-it-qat');
  assert.equal(a.body.stream, false);
  assert.equal(a.body.temperature, 0.1);
  assert.equal(a.body.max_tokens, 4096);
  assert.equal(a.body.reasoning_effort, 'none');
  assert.deepEqual(a.body.messages, [
    { role: 'system', content: host.DEFAULT_SYSTEM_PROMPT },
    { role: 'user', content: text },
  ]);

  const b = host.buildUpstreamRequest(ollama, text, config);
  assert.equal('reasoning_effort' in b.body, false, 'Ollama disables thinking with think:false, not reasoning_effort');
  assert.equal(b.headers.authorization, undefined);
  assert.equal(b.body.model, 'qwen3.5:0.8b');
  assert.equal(b.body.stream, false);
  assert.equal(b.body.think, false);
  assert.deepEqual(b.body.options, { temperature: 0.1, num_predict: 4096, num_ctx: 8192 });
  assert.deepEqual(b.body.messages, [
    { role: 'system', content: host.DEFAULT_SYSTEM_PROMPT },
    { role: 'user', content: text },
  ]);
});

// ===========================================================================
// Route handler + mock upstream tests
// ===========================================================================

test('POST success through LM Studio: 200 shape, probe + chat request details', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port), async (plugin) => {
      assert.equal(plugin.routes.length, 2, 'translation + settings routes are registered');
      assert.equal(plugin.routes.find((route) => route.path === ROUTE).kind, 'exact');
      assert.equal(plugin.routes.find((route) => route.path === ROUTE).path, ROUTE);
      assert.equal(plugin.routes.find((route) => route.path === host.SETTINGS_PATH).kind, 'exact');
      const res = await call(plugin, { body: { text: EN, targetLanguage: 'zh-CN' } });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      assert.match(res.headers.get('content-type'), /^application\/json/);
      assert.deepEqual(res.json, {
        ok: true,
        text: ZH,
        provider: 'lmstudio',
        model: MOCK_MODEL_LM,
        elapsedMs: res.json.elapsedMs,
        webAssist: { requested: false, used: false },
      });
      assert.equal(typeof res.json.elapsedMs, 'number');
      assert.ok(res.json.elapsedMs >= 0);
      assert.equal(posts(ol).length, 0, 'Ollama must not be called when LM Studio succeeds');

      const probe = gets(lm)[0];
      assert.ok(probe, 'probe GET must have been sent');
      assert.equal(probe.path, '/v1/models');
      assert.equal(probe.headers.authorization, 'Bearer lm-studio');
      const chat = lastPost(lm);
      assert.equal(chat.path, '/v1/chat/completions');
      assert.equal(chat.headers.authorization, 'Bearer lm-studio');
      assert.equal(chat.json.model, MOCK_MODEL_LM);
      assert.equal(chat.json.stream, false);
      assert.equal(chat.json.max_tokens, 4096);
      assert.equal(chat.json.temperature, 0.1);
      assert.equal(chat.json.reasoning_effort, 'none', 'LM Studio thinking must be disabled');
      assert.equal(chat.json.think, undefined);
      assert.equal(chat.json.messages.length, 2);
      assert.equal(chat.json.messages[0].role, 'system');
      assert.equal(chat.json.messages[0].content, host.DEFAULT_SYSTEM_PROMPT);
      assert.deepEqual(chat.json.messages[1], { role: 'user', content: EN });
      assert.equal(JSON.stringify(chat.json).includes('SECRET'), false);
    });
  });
});

test('fallback: LM Studio chat 500 -> Ollama 0.8B success with native /api/chat shape', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.chat.mode = 'status';
    lm.state.chat.status = 500;
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port), async (plugin) => {
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 200);
      assert.equal(res.json.ok, true);
      assert.equal(res.json.provider, 'ollama');
      assert.equal(res.json.model, MOCK_MODEL_OL);
      assert.equal(res.json.text, ZH);

      assert.equal(posts(lm).length, 1);
      const chat = lastPost(ol);
      assert.equal(chat.path, '/api/chat');
      assert.equal(chat.headers.authorization, undefined);
      assert.equal(chat.json.model, MOCK_MODEL_OL);
      assert.equal(chat.json.stream, false);
      assert.equal(chat.json.think, false);
      assert.deepEqual(chat.json.options, { temperature: 0.1, num_predict: 4096, num_ctx: 8192 });
      assert.equal(chat.json.messages[0].content, host.DEFAULT_SYSTEM_PROMPT);
      assert.deepEqual(chat.json.messages[1], { role: 'user', content: EN });
      const probe = gets(ol)[0];
      assert.equal(probe.path, '/api/tags');
    });
  });
});

test('probe failure skips the route quickly (no chat call) and logs only sanitized reasons', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.probe.mode = 'status';
    lm.state.probe.status = 503;
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port, { verbose: true }), async (plugin) => {
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 200);
      assert.equal(res.json.provider, 'ollama');
      assert.equal(posts(lm).length, 0, 'failed probe must not be followed by a chat call');
      assert.equal(gets(lm).length, 1);
      assert.ok(plugin.logs.some((line) => line.includes('lmstudio/test-lmstudio') && line.includes('probe_http_503')), plugin.logs.join('\n'));
      assert.equal(plugin.logs.join('\n').includes('SECRET'), false);
      assert.equal(plugin.logs.join('\n').includes(EN), false);
    });
  });
});

test('probe timeout fails fast and cancels the probe request', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.probe.mode = 'timeout';
    const config = makeMockConfig(lmInfo.port, olInfo.port, {
      verbose: true,
      probe: { timeoutMs: 150, cacheTtlMs: 1000, checkModel: true },
      routes: [
        { provider: 'lmstudio', api: 'openai', baseURL: `http://127.0.0.1:${lmInfo.port}/v1`, model: MOCK_MODEL_LM, timeoutMs: 3000 },
        { provider: 'ollama', api: 'ollama', baseURL: `http://127.0.0.1:${olInfo.port}`, model: MOCK_MODEL_OL, timeoutMs: 1000 },
      ],
    });
    await withPlugin(config, async (plugin) => {
      const started = Date.now();
      const res = await call(plugin, { body: { text: EN } });
      const elapsed = Date.now() - started;
      assert.equal(res.status, 200);
      assert.equal(res.json.provider, 'ollama');
      assert.ok(elapsed < 1500, `probe timeout should fail fast, took ${elapsed}ms (route timeout was 3000ms)`);
      assert.equal(posts(lm).length, 0);
      assert.ok(plugin.logs.some((line) => line.includes('probe_timeout')), plugin.logs.join('\n'));
      assert.equal(await waitFor(() => lm.state.aborted >= 1), true, 'aborted probe should close upstream request');
    });
  });
});

test('probe model check: model_not_found skips route before chat', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.probe.mode = 'missing-model';
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port, { verbose: true }), async (plugin) => {
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 200);
      assert.equal(res.json.provider, 'ollama');
      assert.equal(posts(lm).length, 0);
      assert.ok(plugin.logs.some((line) => line.includes('model_not_found')), plugin.logs.join('\n'));
    });
  });
});

test('probe cache: unavailable result cached for TTL, retried after expiry', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.probe.mode = 'status';
    lm.state.probe.status = 503;
    const routesOnlyLm = [
      { provider: 'lmstudio', api: 'openai', baseURL: `http://127.0.0.1:${lmInfo.port}/v1`, model: MOCK_MODEL_LM, timeoutMs: 400 },
    ];
    const config = makeMockConfig(lmInfo.port, olInfo.port, {
      routes: routesOnlyLm,
      probe: { timeoutMs: 200, cacheTtlMs: 250, checkModel: true },
      logFailures: false,
    });
    await withPlugin(config, async (plugin) => {
      const first = await call(plugin, { body: { text: EN } });
      assert.equal(first.status, 502);
      assert.equal(gets(lm).length, 1);
      assert.equal(posts(lm).length, 0);

      lm.state.probe.mode = 'ok';
      const second = await call(plugin, { body: { text: EN } });
      assert.equal(second.status, 502, 'cached unavailable result must still be used within TTL');
      assert.equal(gets(lm).length, 1, 'no new probe within TTL');
      assert.equal(posts(lm).length, 0);

      await delay(320);
      const third = await call(plugin, { body: { text: EN } });
      assert.equal(third.status, 200, 'probe retried after TTL and chat succeeds');
      assert.equal(third.json.provider, 'lmstudio');
      assert.equal(gets(lm).length, 2);
      assert.equal(posts(lm).length, 1);
    });
  });
});

test('probe can be disabled with probe:false (no GET, straight to chat)', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port, { probe: false }), async (plugin) => {
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 200);
      assert.equal(gets(lm).length, 0);
      assert.equal(posts(lm).length, 1);
      assert.equal(posts(ol).length, 0);
    });
  });
});

test('output validation escalates: think tag, untranslated, truncated, bad JSON/shape, empty, HTTP error, redirect, oversized', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    const routes = [
      { provider: 'lmstudio', api: 'openai', baseURL: `http://127.0.0.1:${lmInfo.port}/v1`, model: MOCK_MODEL_LM, timeoutMs: 600 },
      { provider: 'ollama', api: 'ollama', baseURL: `http://127.0.0.1:${olInfo.port}`, model: MOCK_MODEL_OL, timeoutMs: 600 },
    ];
    const config = makeMockConfig(lmInfo.port, olInfo.port, { routes, maxResponseBytes: 1024 });
    await withPlugin(config, async (plugin) => {
      const cases = [
        ['think', () => { lm.state.chat.mode = 'think'; }],
        ['english', () => { lm.state.chat.mode = 'english'; }],
        ['truncated', () => { lm.state.chat.mode = 'truncated'; }],
        ['invalid-json', () => { lm.state.chat.mode = 'invalid-json'; }],
        ['invalid-shape', () => { lm.state.chat.mode = 'invalid-shape'; }],
        ['empty', () => { lm.state.chat.mode = 'empty'; }],
        ['http-status', () => { lm.state.chat.mode = 'status'; lm.state.chat.status = 500; }],
        ['redirect', () => { lm.state.chat.mode = 'redirect'; lm.state.chat.location = `${olInfo.base}/redirected`; }],
        ['too-large', () => { lm.state.chat.mode = 'huge'; lm.state.chat.size = 8000; }],
      ];
      const olPostsBefore = posts(ol).length;
      for (const [name, arrange] of cases) {
        arrange();
        const res = await call(plugin, { body: { text: EN } });
        assert.equal(res.status, 200, `${name}: expected fallback success, got ${res.status} ${res.text}`);
        assert.equal(res.json.ok, true, name);
        assert.equal(res.json.provider, 'ollama', name);
        assert.equal(res.json.model, MOCK_MODEL_OL, name);
      }
      assert.equal(posts(lm).length, cases.length, 'each case attempts LM Studio first');
      assert.equal(posts(ol).length - olPostsBefore, cases.length, 'each case escalates to Ollama');
      assert.equal(ol.state.requests.filter((r) => r.path === '/redirected').length, 0, 'redirect target must never be followed');
    });
  });
});

test('all routes fail -> 502 TRANSLATION_FAILED, no text/provider body in response or logs', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.chat.mode = 'status';
    lm.state.chat.status = 500;
    ol.state.chat.mode = 'status';
    ol.state.chat.status = 503;
    const secret = 'SECRET_USER_TEXT_MARKER_12345';
    const config = makeMockConfig(lmInfo.port, olInfo.port, { verbose: true, logFailures: true });
    await withPlugin(config, async (plugin) => {
      const res = await call(plugin, { body: { text: `${secret} ${EN}` } });
      assert.equal(res.status, 502);
      assert.deepEqual(res.json, { ok: false, error: 'TRANSLATION_FAILED' });
      assert.equal(res.text.includes(secret), false);
      assert.equal(res.text.includes('mock provider secret body'), false);
      assert.equal(res.text.includes('provider'), false);
      const logText = plugin.logs.join('\n');
      assert.equal(logText.includes(secret), false, 'user text must never be logged');
      assert.equal(logText.includes('mock provider secret body'), false, 'provider error bodies must never be logged');
      assert.ok(logText.includes('cn-reason-local: translation failed'), logText);
      assert.ok(logText.includes('http_500'), logText);
      assert.ok(logText.includes('http_503'), logText);
      assert.equal(res.json.text, undefined);
    });
  });
});

test('per-route timeout escalates to next route and aborts the slow upstream', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.chat.mode = 'ok';
    lm.state.chat.delayMs = 1500;
    const config = makeMockConfig(lmInfo.port, olInfo.port, {
      lmTimeoutMs: 200,
      olTimeoutMs: 600,
      verbose: true,
      totalTimeoutMs: 3000,
    });
    await withPlugin(config, async (plugin) => {
      const started = Date.now();
      const res = await call(plugin, { body: { text: EN } });
      const elapsed = Date.now() - started;
      assert.equal(res.status, 200);
      assert.equal(res.json.provider, 'ollama');
      assert.ok(elapsed < 1400, `route timeout should cut LM Studio early, took ${elapsed}ms`);
      assert.equal(await waitFor(() => lm.state.aborted >= 1), true, 'slow chat request should be aborted');
      assert.ok(plugin.logs.some((line) => line.includes('timeout')), plugin.logs.join('\n'));
    });
  });
});

test('whole-chain totalTimeoutMs aborts remaining routes and returns 502 within budget', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.chat.mode = 'ok';
    lm.state.chat.delayMs = 2000;
    const config = makeMockConfig(lmInfo.port, olInfo.port, {
      lmTimeoutMs: 5000,
      olTimeoutMs: 5000,
      totalTimeoutMs: 250,
      probe: { timeoutMs: 300, cacheTtlMs: 1000, checkModel: true },
      logFailures: false,
    });
    await withPlugin(config, async (plugin) => {
      const started = Date.now();
      const res = await call(plugin, { body: { text: EN } });
      const elapsed = Date.now() - started;
      assert.equal(res.status, 502);
      assert.deepEqual(res.json, { ok: false, error: 'TRANSLATION_FAILED' });
      assert.ok(elapsed < 1200, `total budget should cut the chain at ~250ms, took ${elapsed}ms`);
      assert.equal(posts(ol).length, 0, 'Ollama must not be attempted after the budget is gone');
      assert.equal(await waitFor(() => lm.state.aborted >= 1), true, 'in-flight route must be aborted on budget expiry');
    });
  });
});

test('client disconnect aborts the in-flight upstream and does not call the next route', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    lm.state.chat.mode = 'ok';
    lm.state.chat.delayMs = 2000;
    const config = makeMockConfig(lmInfo.port, olInfo.port, {
      lmTimeoutMs: 5000,
      olTimeoutMs: 5000,
      totalTimeoutMs: 10000,
    });
    await withPlugin(config, async (plugin) => {
      const controller = new AbortController();
      const pending = fetch(plugin.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text: EN }),
        signal: controller.signal,
      });
      await delay(120);
      controller.abort();
      await assert.rejects(pending, (error) => error?.name === 'AbortError');
      assert.equal(await waitFor(() => lm.state.aborted >= 1), true, 'upstream request must be aborted after client disconnect');
      await delay(120);
      assert.equal(posts(ol).length, 0, 'client abort must stop escalation');
      assert.equal(lm.state.aborted >= 1, true);

      // The route must remain usable afterwards.
      lm.state.chat.delayMs = 0;
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 200);
      assert.equal(res.json.provider, 'lmstudio');
    });
  });
});

test('method and content-type guards: 405 + Allow, 415, no upstream traffic', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port), async (plugin) => {
      const get = await call(plugin, { method: 'GET' });
      assert.equal(get.status, 405);
      assert.equal(get.headers.get('allow'), 'POST');
      assert.equal(get.text, '');

      const plain = await call(plugin, { headers: { 'content-type': 'text/plain' }, body: 'hello' });
      assert.equal(plain.status, 415);
      assert.deepEqual(plain.json, { ok: false, error: 'UNSUPPORTED_MEDIA_TYPE' });

      const form = await call(plugin, { headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'text=hi' });
      assert.equal(form.status, 415);

      const jsonWithCharset = await call(plugin, { headers: { 'content-type': 'application/json; charset=utf-8' }, body: { text: EN } });
      assert.equal(jsonWithCharset.status, 200);

      assert.equal(posts(lm).length, 1, 'only the valid JSON request reaches upstream');
      assert.equal(posts(ol).length, 0);
    });
  });
});

test('DSH 0.3 route admission: routes require auth; handlers reject missing/non-owner Peers with 403 before method/body handling and contact no upstream', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    const config = makeMockConfig(lmInfo.port, olInfo.port);
    const ownerPeer = { principal: { kind: 'owner' } };
    const peerFor = (req) => {
      if (req.headers['x-test-peer'] === 'owner') return ownerPeer;
      if (req.headers['x-test-peer'] === 'other') return { principal: { kind: 'other' } };
      return undefined;
    };
    await withPlugin(
      config,
      async (plugin) => {
        assert.equal(plugin.routes.length, 2, 'both plugin routes are registered');
        assert.deepEqual(plugin.routes.map((route) => route.auth), ['required', 'required']);

        const noPeerGet = await call(plugin, { method: 'GET' });
        assert.equal(noPeerGet.status, 403);
        assert.equal(noPeerGet.text, '', 'owner-only rejection has an empty body');
        const otherPost = await call(plugin, { headers: { 'x-test-peer': 'other' }, body: { text: EN } });
        assert.equal(otherPost.status, 403);
        assert.equal(otherPost.text, '');
        assert.equal(posts(lm).length, 0, 'denied request must not reach the upstream');
        assert.equal(gets(lm).length, 0);
        assert.equal(posts(ol).length, 0);

        const ownerGet = await call(plugin, { method: 'GET', headers: { 'x-test-peer': 'owner' } });
        assert.equal(ownerGet.status, 405, 'an owner Peer passes the fence and reaches method handling');
        assert.equal(ownerGet.headers.get('allow'), 'POST');

        const allowed = await call(plugin, { headers: { 'x-test-peer': 'owner' }, body: { text: EN } });
        assert.equal(allowed.status, 200);
        assert.equal(allowed.json.provider, 'lmstudio');
      },
      { peerFor },
    );
  });
});

test('request validation: bad JSON/fields -> 400, empty text -> 200 empty with no upstream call', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port), async (plugin) => {
      for (const body of ['not json', '[]', '{}', { text: 123 }, { text: null }, { text: 'hi', targetLanguage: 7 }, { text: 'hi', targetLanguage: 'en' }, { text: 'hi', targetLanguage: 'zh-TW' }]) {
        const res = await call(plugin, { body });
        assert.equal(res.status, 400, JSON.stringify(body));
        assert.deepEqual(res.json, { ok: false, error: 'BAD_REQUEST' }, JSON.stringify(body));
      }
      assert.equal(posts(lm).length, 0);
      assert.equal(gets(lm).length, 0);

      const empty = await call(plugin, { body: { text: '   \n\t ' } });
      assert.equal(empty.status, 200);
      assert.deepEqual(empty.json, { ok: true, text: '', provider: '', model: '', elapsedMs: 0 });
      assert.equal(posts(lm).length, 0);

      const zhTarget = await call(plugin, { body: { text: 'hi', targetLanguage: 'zh' } });
      assert.equal(zhTarget.status, 200);
      assert.equal(zhTarget.json.ok, true);
    });
  });
});

test('size limits: request body > maxBodyBytes -> 413 PAYLOAD_TOO_LARGE; text > maxTextChars -> 413 TEXT_TOO_LONG', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    const config = makeMockConfig(lmInfo.port, olInfo.port, { maxBodyBytes: 512, maxTextChars: 8000 });
    await withPlugin(config, async (plugin) => {
      const res = await call(plugin, { body: { text: 'a'.repeat(900) } });
      assert.equal(res.status, 413);
      assert.deepEqual(res.json, { ok: false, error: 'PAYLOAD_TOO_LARGE' });
      assert.equal(posts(lm).length, 0);
      assert.equal(gets(lm).length, 0);
    });

    const config2 = makeMockConfig(lmInfo.port, olInfo.port, { maxTextChars: 50 });
    await withPlugin(config2, async (plugin) => {
      const res = await call(plugin, { body: { text: 'a'.repeat(51) } });
      assert.equal(res.status, 413);
      assert.deepEqual(res.json, { ok: false, error: 'TEXT_TOO_LONG', maxTextChars: 50 });
      assert.equal(posts(lm).length, 0);
      assert.equal(gets(lm).length, 0);
    });
  });
});

test('non-loopback route is dropped at config time; empty chain fails 502 without any upstream call', async () => {
  await withMocks(async ({ lm, ol, lmInfo, olInfo }) => {
    const config = {
      logFailures: true,
      routes: [
        { provider: 'lmstudio', api: 'openai', baseURL: 'http://example.com/v1', model: 'evil-model' },
        { provider: 'ollama', api: 'ollama', baseURL: 'http://10.0.0.9:11434', model: 'evil-model-2' },
      ],
    };
    await withPlugin(config, async (plugin) => {
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 502);
      assert.deepEqual(res.json, { ok: false, error: 'TRANSLATION_FAILED' });
      assert.equal(posts(lm).length, 0);
      assert.equal(posts(ol).length, 0);
      assert.ok(plugin.logs.some((line) => line.includes('loopback')), plugin.logs.join('\n'));
      assert.ok(plugin.logs.some((line) => line.includes('no routes configured')), plugin.logs.join('\n'));
    });
  });
});

test('enabled:false registers no route', async () => {
  await withMocks(async ({ lmInfo, olInfo }) => {
    await withPlugin(makeMockConfig(lmInfo.port, olInfo.port, { enabled: false }), async (plugin) => {
      assert.equal(plugin.routes.length, 0);
      const res = await call(plugin, { body: { text: EN } });
      assert.equal(res.status, 404);
    });
  });
});

// ===========================================================================
// Real local services (loopback only; skipped when unavailable)
// ===========================================================================

async function probeOllama() {
  try {
    const res = await fetch('http://127.0.0.1:11434/api/tags', { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body = await res.json();
    const models = Array.isArray(body?.models) ? body.models.map((m) => m?.name ?? m?.model) : [];
    return models;
  } catch {
    return null;
  }
}

async function probeLmStudio() {
  try {
    const res = await fetch('http://127.0.0.1:1234/v1/models', { signal: AbortSignal.timeout(2000) });
    if (!res.ok) return null;
    const body = await res.json();
    return Array.isArray(body?.data) ? body.data.map((m) => m?.id) : [];
  } catch {
    return null;
  }
}

test('REAL: default chain translates via local LM Studio / Ollama (skipped when neither is up)', async () => {
  const ollamaModels = await probeOllama();
  const lmModels = await probeLmStudio();
  console.log(`     [real] LM Studio /v1/models: ${lmModels === null ? 'unreachable' : JSON.stringify(lmModels)}`);
  console.log(`     [real] Ollama /api/tags: ${ollamaModels === null ? 'unreachable' : JSON.stringify(ollamaModels)}`);
  if (ollamaModels === null && lmModels === null) skip('neither LM Studio nor Ollama is reachable on loopback');
  if (lmModels === null && !ollamaModels?.includes('qwen3.5:0.8b')) skip('LM Studio is down and Ollama lacks qwen3.5:0.8b');

  await withPlugin({ logFailures: true }, async (plugin) => {
    const started = Date.now();
    const res = await call(plugin, { body: { text: EN }, timeoutMs: 48000 });
    const wall = Date.now() - started;
    console.log(`     [real] default chain -> HTTP ${res.status} ${JSON.stringify(res.json?.provider ?? '')}/${JSON.stringify(res.json?.model ?? '')} elapsedMs=${res.json?.elapsedMs} wall=${wall}ms text=${JSON.stringify((res.json?.text ?? '').slice(0, 80))}`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    assert.equal(typeof res.json.text, 'string');
    assert.ok(res.json.text.length > 0);
    assert.ok(host.countCjk(res.json.text) >= 2, `translation should contain Chinese: ${res.json.text.slice(0, 80)}`);
    assert.equal(host.hasThinkTag(res.json.text), false);
    assert.equal(['lmstudio', 'ollama'].includes(res.json.provider), true);
    if (res.json.provider === 'lmstudio') {
      assert.equal(res.json.model, 'gemma-4-12b-it-qat');
    } else {
      assert.equal(res.json.model, 'qwen3.5:0.8b');
    }
    assert.equal(typeof res.json.elapsedMs, 'number');
    assert.ok(res.json.elapsedMs >= 0 && res.json.elapsedMs <= 40000);
    assert.equal(JSON.stringify(res.json).includes(EN), false, 'response must contain translation, not echo input');
  });
});

test('REAL: forced LM Studio outage falls back to Ollama qwen3.5:0.8b (skipped when Ollama is down)', async () => {
  const ollamaModels = await probeOllama();
  if (ollamaModels === null || !ollamaModels.includes('qwen3.5:0.8b')) skip('Ollama with qwen3.5:0.8b is not available');
  const deadPort = await freePort();
  const config = {
    logFailures: true,
    probe: { timeoutMs: 800, cacheTtlMs: 5000, checkModel: true },
    routes: [
      { provider: 'lmstudio', api: 'openai', baseURL: `http://127.0.0.1:${deadPort}/v1`, model: 'gemma-4-12b-it-qat', timeoutMs: 15000 },
      { provider: 'ollama', api: 'ollama', baseURL: 'http://127.0.0.1:11434', model: 'qwen3.5:0.8b', timeoutMs: 15000 },
    ],
  };
  await withPlugin(config, async (plugin) => {
    const started = Date.now();
    const res = await call(plugin, { body: { text: EN }, timeoutMs: 30000 });
    const wall = Date.now() - started;
    console.log(`     [real] forced LM Studio outage -> HTTP ${res.status} ${JSON.stringify(res.json?.provider ?? '')}/${JSON.stringify(res.json?.model ?? '')} elapsedMs=${res.json?.elapsedMs} wall=${wall}ms text=${JSON.stringify((res.json?.text ?? '').slice(0, 80))}`);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.ok, true);
    assert.equal(res.json.provider, 'ollama');
    assert.equal(res.json.model, 'qwen3.5:0.8b');
    assert.ok(res.json.text.length > 0);
    assert.ok(host.countCjk(res.json.text) >= 2, `translation should contain Chinese: ${res.json.text.slice(0, 80)}`);
    assert.equal(host.hasThinkTag(res.json.text), false);
    assert.ok(wall < 30000, `fallback should finish well within the 40s budget, took ${wall}ms`);
    assert.equal(EN.includes(res.json.text), false);
  });
});

// ---------------------------------------------------------------------------
// Run
// ---------------------------------------------------------------------------

let passed = 0;
let failed = 0;
let skipped = 0;
const startedAt = Date.now();
for (const entry of tests) {
  const label = entry.name.startsWith('REAL:') ? entry.name : entry.name;
  try {
    await entry.fn();
    passed += 1;
    console.log(`ok   ${label}`);
  } catch (error) {
    if (error?.skip === true) {
      skipped += 1;
      console.log(`skip ${label} — ${error.message}`);
    } else {
      failed += 1;
      console.log(`FAIL ${label}`);
      console.log(String(error?.stack ?? error).split('\n').slice(0, 8).map((line) => `     ${line}`).join('\n'));
    }
  }
}
console.log(`\n${passed} passed, ${failed} failed, ${skipped} skipped in ${Date.now() - startedAt}ms`);
process.exitCode = failed > 0 ? 1 : 0;
