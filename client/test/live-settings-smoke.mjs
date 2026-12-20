/**
 * Live settings smoke: real host/index.js settings handler + real client helpers.
 *
 * Starts a temporary loopback HTTP server with the real Host settings handler
 * (temporary owner Peer, fake config editor backed by the in-memory config,
 * injected discover lists so no local model service is required), then drives
 * the real browser module's fetchSettings/postSettings/saveSettingsWithRecovery
 * against it. No DSH installation, profile changes, or external network use.
 *
 * Run (DSH bundled Node): node client/test/live-settings-smoke.mjs
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import vm from "node:vm";
import { createSettingsHandler, normalizeConfig } from "../../host/index.js";

const LOCAL_AVAILABLE = [
  {
    provider: "lmstudio",
    label: "LM Studio",
    api: "openai",
    baseURL: "http://127.0.0.1:1234/v1",
    model: "gemma-4-12b-it-qat",
  },
  {
    provider: "ollama",
    label: "Ollama",
    api: "ollama",
    baseURL: "http://127.0.0.1:11434",
    model: "qwen3.5:0.8b",
  },
  {
    provider: "ollama",
    label: "Ollama",
    api: "ollama",
    baseURL: "http://127.0.0.1:11434",
    model: "qwen3.8:27b",
  },
];
const DSH_AVAILABLE = [
  {
    provider: "deepseek",
    displayName: "DeepSeek",
    models: [
      { id: "deepseek-chat", name: "DeepSeek Chat" },
      { id: "deepseek-reasoner", name: "DeepSeek Reasoner" },
    ],
  },
];

function loadClient() {
  const source = fs.readFileSync(new URL("../client.js", import.meta.url), "utf8");
  let registration = null;
  const originalWindow = globalThis.window;
  globalThis.window = {
    __ModuleLoader__: {
      load(entry) {
        registration = entry;
      },
    },
  };
  try {
    vm.runInThisContext(source, { filename: "client.js" });
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
  assert.ok(registration, "client module registration missing");
  const clientModule = registration.factory((id) => {
    if (id === "react") {
      return {
        createElement(type, props, ...children) {
          return { type, props: props || {}, children };
        },
      };
    }
    throw new Error("unexpected require(" + JSON.stringify(id) + ")");
  });
  return clientModule.__internals;
}

const internals = loadClient();

// --- real Host handler with a mutable in-memory config ---------------------
const { config: config, warnings } = normalizeConfig({});
assert.equal(warnings.length, 0);
assert.equal(config.routes.length, 2);

let edits = 0;
let dropNextPost = false;
let activeRes = null;
const editor = {
  async edit(_entry, updater) {
    const current = { ...config, routes: config.routes };
    const next = updater(current);
    config.routes = next.routes;
    config.webAssist = next.webAssist;
    edits += 1;
    // Simulate the Host hot-reloading and dropping the POST response after the
    // config was already persisted: the client must re-GET and verify.
    if (dropNextPost && activeRes !== null && !activeRes.destroyed) {
      dropNextPost = false;
      activeRes.destroy();
    }
  },
};
const handler = createSettingsHandler(config, {
  getLlm: () => ({ prepareCall() {}, stream() {} }),
  getWeb: () => ({ search: async () => ({}) }),
  getConfigEditor: () => editor,
  getEntry: () => ({ id: "cn-reason-local" }),
  discoverLocalModels: async () => LOCAL_AVAILABLE,
  discoverDshModels: async () => DSH_AVAILABLE,
  logger: { warn: (message) => console.warn("[host warn]", message) },
});

// DSH 0.3 admits the request before the handler and passes the owner Peer.
const OWNER_PEER = { principal: { kind: "owner" } };
const server = http.createServer((req, res) => {
  activeRes = res;
  handler(req, res, OWNER_PEER)
    .catch((error) => {
      if (!res.destroyed) {
        res.statusCode = 500;
        res.end("handler failed: " + error.message);
      }
    })
    .finally(() => {
      if (activeRes === res) activeRes = null;
    });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;
const endpoint = `http://127.0.0.1:${port}/cn-reason-local/settings`;

const calls = [];
const fetchImpl = async (url, init) => {
  calls.push({ url, method: init && init.method, headers: init && init.headers, body: init && init.body });
  return globalThis.fetch(url, init);
};

try {
  // 1. GET settings through the real client transport.
  const initial = await internals.fetchSettings({ endpoint, fetchImpl });
  assert.equal(initial.config.routes.length, 2);
  assert.equal(initial.config.webAssist, false);
  assert.equal(initial.config.totalTimeoutMs, 40000);
  assert.equal(initial.config.routes[0].kind, "local");
  assert.equal(initial.config.routes[0].provider, "lmstudio");
  assert.equal("apiKey" in initial.config.routes[0], false, "GET must omit apiKey");
  assert.deepEqual(initial.capabilities, { web: true, llm: true, configEditor: true });
  assert.equal(initial.available.local.length, 3);
  assert.equal(initial.available.dsh[0].displayName, "DeepSeek");
  console.log("PASS 1: fetchSettings GET normalizes real Host data; apiKey omitted");

  // 2. Add a DSH online route + enable webAssist, then save with recovery logic.
  const draft = internals.configToDraft(initial.config);
  const added = internals.makeDshRoute("deepseek", "deepseek-chat");
  assert.deepEqual(added, { kind: "dsh", provider: "deepseek", model: "deepseek-chat" });
  draft.routes = internals.appendRoute(draft.routes, added);
  draft.webAssist = true;
  assert.equal(internals.validateSettingsDraft(draft).ok, true);

  const outcome = await internals.saveSettingsWithRecovery(draft, { endpoint, fetchImpl, verifyDelays: [0, 20, 50] });
  assert.equal(outcome.applied, true);
  assert.equal(outcome.recovered, false);
  assert.ok(outcome.settings);
  assert.equal(outcome.settings.config.routes.length, 3);
  assert.equal(outcome.settings.config.routes[2].kind, "dsh");
  assert.equal(outcome.settings.config.routes[2].model, "deepseek-chat");
  assert.equal(outcome.settings.config.webAssist, true);
  assert.equal(edits, 1);
  // The Host preserved the existing local route's apiKey even though the client
  // never sent one (GET omits it).
  assert.equal(config.routes[0].apiKey, "lm-studio");
  const postCall = calls.find((call) => call.method === "POST");
  assert.ok(postCall, "a POST was sent");
  assert.deepEqual(Object.keys(JSON.parse(postCall.body)), ["routes", "webAssist"]);
  assert.equal(postCall.body.includes("apiKey"), false);
  assert.equal(postCall.body.includes("lm-studio"), false);
  assert.deepEqual(calls.map((call) => call.method), ["GET", "POST", "GET"]);
  console.log("PASS 2: POST {routes,webAssist} saved through real Host; apiKey never sent; route options preserved");

  // 3. Reload and verify the Host now returns the new shape (optional fields added).
  calls.length = 0;
  const reloaded = await internals.fetchSettings({ endpoint, fetchImpl });
  assert.equal(reloaded.config.routes.length, 3);
  assert.equal(reloaded.config.webAssist, true);
  assert.equal(reloaded.config.routes[0].kind, "local");
  assert.equal("apiKey" in reloaded.config.routes[0], false);
  assert.equal(typeof reloaded.config.routes[0].timeoutMs, "number");
  assert.equal(typeof reloaded.config.routes[2].timeoutMs, "number");
  assert.equal(internals.routeDisplayLabel(reloaded.config.routes[2], reloaded.available), "DeepSeek / DeepSeek Chat");
  assert.equal(internals.routeDisplayLabel(reloaded.config.routes[0], reloaded.available), "LM Studio / gemma-4-12b-it-qat");
  console.log("PASS 3: reload GET returns server-normalized routes and available metadata resolves labels");

  // 4. Round-trip the reloaded draft (with optional fields) back to the Host.
  const roundTrip = internals.configToDraft(reloaded.config);
  roundTrip.routes = internals.moveRoute(roundTrip.routes, 2, -1); // deepseek before ollama qwen3.5
  const second = await internals.saveSettingsWithRecovery(roundTrip, { endpoint, fetchImpl, verifyDelays: [0, 20] });
  assert.equal(second.applied, true);
  assert.equal(edits, 2);
  const afterSecond = await internals.fetchSettings({ endpoint, fetchImpl });
  assert.deepEqual(
    afterSecond.config.routes.map((route) => `${route.kind}:${route.provider}:${route.model}`),
    ["local:lmstudio:gemma-4-12b-it-qat", "dsh:deepseek:deepseek-chat", "local:ollama:qwen3.5:0.8b"],
  );
  assert.equal(afterSecond.config.routes[0].apiKey, undefined);
  assert.equal(config.routes[0].apiKey, "lm-studio");
  console.log("PASS 4: reordered existing routes with optional fields round-trip cleanly");

  // 5. Host-side validation error: non-loopback baseURL -> 400 BAD_REQUEST with detail.
  const bad = internals.configToDraft(afterSecond.config);
  bad.routes[0] = { ...bad.routes[0], baseURL: "http://example.invalid/v1" };
  calls.length = 0;
  await assert.rejects(
    () => internals.saveSettingsWithRecovery(bad, { endpoint, fetchImpl, verifyDelays: [0, 0, 0] }),
    (error) => {
      assert.equal(error.code, "BAD_REQUEST");
      assert.equal(error.status, 400);
      assert.match(String(error.detail), /baseURL|loopback/i);
      const text = internals.describeSettingsError(error, "save", internals.makeT(undefined));
      assert.match(text, /保存设置失败 \(BAD_REQUEST: .*baseURL.*\)/);
      return true;
    },
  );
  assert.equal(edits, 2, "invalid save was not applied");
  assert.deepEqual(calls.map((call) => call.method), ["POST", "GET"], "4xx uses a single verification GET");
  console.log("PASS 5: Host 400 validation detail surfaces via client (4xx verified once, not applied)");

  // 6. Client-side empty-route validation prevents a generic Host 400.
  await assert.rejects(
    () => internals.saveSettingsWithRecovery({ routes: [], webAssist: false }, { endpoint, fetchImpl }),
    (error) => {
      assert.equal(error.code, "EMPTY_ROUTES");
      assert.equal(error.validation, true);
      return true;
    },
  );
  assert.equal(
    internals.describeSettingsError({ code: "EMPTY_ROUTES", validation: true }, "save", internals.makeT(undefined)),
    "至少需要保留一条翻译路由。",
  );
  console.log("PASS 6: empty route list rejected client-side with localized message");

  // 7. Simulate HMR dropping the POST response after the save was applied.
  const beforeDrop = await internals.fetchSettings({ endpoint, fetchImpl });
  const droppedDraft = internals.configToDraft(beforeDrop.config);
  droppedDraft.routes = internals.appendRoute(droppedDraft.routes, internals.makeDshRoute("deepseek", "deepseek-reasoner"));
  droppedDraft.webAssist = false;
  calls.length = 0;
  dropNextPost = true;
  const recovered = await internals.saveSettingsWithRecovery(droppedDraft, { endpoint, fetchImpl, verifyDelays: [0, 50, 150] });
  assert.equal(recovered.applied, true);
  assert.equal(recovered.recovered, true, "the dropped response is recovered by re-GET + compare");
  assert.ok(recovered.settings);
  assert.equal(recovered.settings.config.webAssist, false);
  assert.ok(recovered.settings.config.routes.some((route) => route.kind === "dsh" && route.model === "deepseek-reasoner"));
  assert.equal(edits, 3);
  assert.deepEqual(calls.map((call) => call.method), ["POST", "GET"], "POST dropped; verification GET confirmed it");
  console.log("PASS 7: HMR-dropped POST response recovered by re-GET verification against real Host");

  console.log("live-settings-smoke: OK");
} finally {
  await new Promise((resolve) => server.close(resolve));
}
