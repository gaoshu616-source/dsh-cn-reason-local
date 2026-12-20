/*
 * Optional live smoke test for the client ↔ Host route contract.
 *
 * Unlike client-core.test.cjs (pure, mocked, always runnable), this script
 * starts the real Host handler (`host/index.js`) on a temporary loopback
 * server and lets the real client module call it with a real local model.
 * It does NOT install the plugin, does NOT use the DSH desktop origin/cookie
 * auth (the temporary WebServer stub passes an owner Peer like DSH 0.3 does),
 * and does NOT touch any Session or profile file.
 *
 * Requirements:
 *   - host/index.js present (task-1)
 *   - LM Studio (gemma-4-12b-it-qat) and/or Ollama (qwen3.5:0.8b) reachable
 *     on their default loopback endpoints; the Host decides which one serves.
 *
 * Run from the plugin root (Node 20+; DSH's bundled Node is fine):
 *   node client/test/live-host-smoke.mjs
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PATH = path.resolve(HERE, "../client.js");
const HOST_PATH = path.resolve(HERE, "../../host/index.js");

const host = await import(pathToFileURL(HOST_PATH).href);

const OWNER_PEER = { principal: { kind: "owner" } };

function startServer(config, peer = OWNER_PEER) {
  const handler = host.createTranslateHandler(config, {
    logger: { warn: (...args) => console.log("host:", ...args), error: () => {} },
  });
  const server = http.createServer((req, res) => {
    handler(req, res, peer).catch((error) => {
      res.statusCode = 500;
      res.end(String(error));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

function loadClient() {
  let registration = null;
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const previousWindow = globalThis.window;
  globalThis.window = { __ModuleLoader__: { load(entry) { registration = entry; } } };
  try {
    vm.runInThisContext(readFileSync(CLIENT_PATH, "utf8"), { filename: CLIENT_PATH });
  } finally {
    if (hadWindow) globalThis.window = previousWindow;
    else delete globalThis.window;
  }
  assert.ok(registration, "client.js must register through window.__ModuleLoader__.load");
  // Only the module contract is needed here; components are never rendered.
  const reactStub = {
    createElement() {},
    useState() {},
    useMemo() {},
    useRef() {},
    useEffect() {},
  };
  return registration.factory((id) => {
    if (id === "react") return reactStub;
    throw new Error(`unexpected require(${JSON.stringify(id)})`);
  });
}

const moduleExports = loadClient();
const internals = moduleExports.__internals;

// --- success path: same-origin route with the real Host handler and a real local model ---
const okServer = await startServer(host.normalizeConfig({}).config);
try {
  const sample =
    "Let me check the current implementation of parseArgs and then fix the failing test.";
  const started = Date.now();
  const result = await internals.translateViaHost(sample, undefined, {
    fetchImpl: (url, init) => fetch(okServer.url + url, init),
  });
  const elapsed = Date.now() - started;
  console.log("success:", JSON.stringify({ elapsedMsClient: elapsed, ...result }));
  assert.equal(typeof result.text, "string");
  assert.match(result.text, /[\u3400-\u4dbf\u4e00-\u9fff]/, "translation must contain Chinese");
  assert.ok(result.provider === "lmstudio" || result.provider === "ollama");
  assert.ok(typeof result.model === "string" && result.model.length > 0);
  assert.ok(typeof result.elapsedMs === "number");
  console.log("live-host-smoke: success path OK");
} finally {
  await okServer.close();
}

// --- auth-fence path: a non-owner request is a typed failure, never a thrown render ---
const deniedServer = await startServer(host.normalizeConfig({}).config, null);
try {
  let code = null;
  try {
    await internals.translateViaHost("Let me check the implementation.", undefined, {
      fetchImpl: (url, init) => fetch(deniedServer.url + url, init),
    });
  } catch (error) {
    code = error.code;
  }
  assert.equal(code, "http-403");
  console.log("live-host-smoke: 403 auth fence maps to failure code http-403");
} finally {
  await deniedServer.close();
}

console.log("live-host-smoke: OK");
