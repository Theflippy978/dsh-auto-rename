/**
 * apply() 冒烟测试：用假的 ctx 把 host 半边跑一遍，验证
 *  - 服务缺失时不抛错（降级）
 *  - 不注册标题 provider，只提供 HTTP 桥
 *  - HTTP 桥路由的 kind/path 正确，且拒绝非 POST 与非本机来源
 *  - 建议路由能走通（执行层用替身，契约对齐执行层）
 *
 * 这一步不需要 DSH 在跑，是「改完先证明接线对」的最小成本手段。
 * 依赖：schemastery 在本地链接可用。
 */

import assert from "node:assert/strict";
import { apply, Config, inject, name } from "../lib/index.js";
import { DEFAULTS, PROVIDER_ID, REASONING_TOKEN_FLOOR } from "../lib/config.js";

// ---- 假 ctx ----

function makeCtx(overrides = {}) {
  const services = new Map();
  const effects = [];
  const warns = [];
  const routes = [];
  const ctx = {
    get: (key) => services.get(key),
    effect: (fn, label) => {
      effects.push({ label, dispose: fn() });
    },
    logger: { warn: (...args) => warns.push(args.join(" ")) },
    ...overrides
  };
  return { ctx, services, effects, warns, routes };
}

function makeWebServer(routes) {
  return {
    register: (route) => {
      routes.push(route);
      return () => {};
    }
  };
}

/** 最小 response 替身：记录 status 与 JSON body。 */
function makeRes() {
  return {
    status: undefined,
    headers: undefined,
    body: undefined,
    headersSent: false,
    writableEnded: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(text) {
      this.body = text === undefined ? undefined : JSON.parse(text);
      this.writableEnded = true;
    }
  };
}

function makeStreamRes() {
  return {
    status: undefined,
    headers: undefined,
    chunks: [],
    ended: false,
    headersSent: false,
    writableEnded: false,
    flushed: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    flushHeaders() {
      this.flushed = true;
    },
    write(chunk) {
      this.chunks.push(String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined) this.write(chunk);
      this.ended = true;
      this.writableEnded = true;
    },
    get events() {
      return this.chunks.join("").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    }
  };
}

/** 最小 request 替身：本机 + POST + 给定 body。 */
function makeReq(body, { address = "127.0.0.1", host = "127.0.0.1:8080", method = "POST" } = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(JSON.stringify(body), "utf8")];
  return {
    socket: { remoteAddress: address },
    headers: { host },
    method,
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) yield chunk;
    }
  };
}

function makeSession(id, messages, route) {
  const events = [];
  if (route !== undefined) {
    events.push({ type: "request/header", seq: 0, data: { header: { config: route } } });
  }
  for (const [index, text] of messages.entries()) {
    events.push({
      type: "user/message",
      seq: index + 1,
      data: { source: { kind: "user" }, content: [{ type: "text", text }] }
    });
  }
  return { id, snapshotEvents: () => events };
}

function routeOf(routes, path) {
  return routes.find((route) => route.path === path);
}

// ---- 1. 元数据 ----

assert.equal(name, "dsh-auto-rename");
assert.deepEqual(inject, ["sessionTitle", "llm", "sessions", "webServer"]);
assert.ok(Config, "Config must be exported");
assert.deepEqual(Object.keys(Config.dict), [
  "autoRenameEnabled",
  "modelSource",
  "provider",
  "model",
  "targetCjkCharacters",
  "maxInputBytes",
  "maxOutputTokens",
  "timeoutMs",
  "suggestionCount",
  "allowUnlock",
  "retryCount",
  "reasoningEffort"
], "the config schema must expose exactly the user-facing fields");

// 每个字段都必须带 .default() 且 volatile：默认值与 DEFAULTS 一致。
{
  const expectedDefaults = {
    autoRenameEnabled: DEFAULTS.autoRenameEnabled,
    modelSource: DEFAULTS.modelSource,
    provider: DEFAULTS.provider,
    model: DEFAULTS.model,
    targetCjkCharacters: DEFAULTS.targetCjkCharacters,
    maxInputBytes: DEFAULTS.maxInputBytes,
    maxOutputTokens: DEFAULTS.maxOutputTokens,
    timeoutMs: DEFAULTS.timeoutMs,
    suggestionCount: DEFAULTS.suggestionCount,
    allowUnlock: DEFAULTS.allowUnlock,
    retryCount: DEFAULTS.retryCount,
    reasoningEffort: DEFAULTS.reasoningEffort
  };
  for (const [field, want] of Object.entries(expectedDefaults)) {
    const schema = Config.dict[field];
    assert.equal(schema.meta?.default, want, `${field} must declare a default so the host's reset button restores a value`);
    assert.equal(schema.meta?.volatile, true, `${field} stays volatile so a settings change never reloads the plugin`);
  }
}

// ---- 2. 服务缺失时降级，不抛错 ----

{
  const { ctx, warns } = makeCtx();
  apply(ctx, {});
  assert.equal(warns.length, 1, "missing services must warn exactly once");
  assert.match(warns[0], /sessionTitle or llm service unavailable/);
}

// ---- 3. 正常路径：注册本插件 provider 并拦截其他注册，同时注册路由 ----

{
  const { ctx, services, warns, routes } = makeCtx({ __slotBinds: [] });
  const registered = [];
  services.set("sessionTitle", { register: (provider) => registered.push(provider) });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));

  apply(ctx, {});
  assert.equal(warns.length, 0, "healthy path must not warn");
  assert.equal(registered.length, 1, "the plugin registers its own title provider");
  assert.equal(registered[0].id, PROVIDER_ID, "the provider identity is this plugin");
  assert.equal(registered[0].automatic, "all-prompts", "auto-rename enabled uses all-prompts");
  services.get("sessionTitle").register({ id: "other-provider", automatic: "first-prompt", generate: () => {} });
  assert.equal(registered.length, 1, "other provider registrations are ignored");
  assert.equal(ctx.__slotBinds.length, 0, "naming does not bind the shared title slot");

  assert.deepEqual(
    routes.map((route) => [route.kind, route.path]),
    [
      ["exact", "/dsh-auto-rename/config"],
      ["exact", "/dsh-auto-rename/settings"],
      ["exact", "/dsh-auto-rename/suggest"],
      ["exact", "/dsh-auto-rename/refresh-title"]
    ]
  );
  assert.ok(routes.every((route) => typeof route.handler === "function"));
}

// ---- 4. 建议路径走通全链路（执行层替身对齐执行层契约） ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  const registered = [];
  services.set("sessionTitle", { register: (provider) => registered.push(provider) });
  services.set("llm", {});
  const session = makeSession("live", ["写一个 DSH 自动重命名插件"], { provider: "acme", model: "nested/main" });
  services.set("sessions", { get: (id) => (id === "live" ? session : undefined) });
  services.set("webServer", makeWebServer(routes));

  const seen = [];
  ctx.__testTitleGeneration = (payload) => {
    seen.push(payload);
    return {
      blocks: [{ type: "text", text: "插件标题建议" }],
      finish: { kind: "stop" },
      model: payload.selection.route
    };
  };
  apply(ctx, { suggestionCount: 1 });

  const suggest = routeOf(routes, "/dsh-auto-rename/suggest");
  const res = makeStreamRes();
  await suggest.handler(makeReq({ sessionId: "live" }), res);
  assert.equal(registered.length, 1, "suggestion generation keeps one provider registration");
  assert.deepEqual(res.events, [{ type: "title", title: "插件标题建议" }, { type: "done" }]);
  assert.equal(ctx.__slotBinds.length, 0, "naming does not bind the shared title slot");

  const payload = seen[0];
  assert.equal(payload.titleProvider, "dsh-auto-rename");
  assert.deepEqual(Object.keys(payload.config).sort(), ["maxInputBytes", "maxOutputTokens", "timeoutMs"]);
  assert.equal(payload.config.maxOutputTokens, REASONING_TOKEN_FLOOR, "unresolved reasoning capability raises the output cap");
  assert.equal(payload.config.maxInputBytes, DEFAULTS.maxInputBytes);
  assert.equal(payload.config.timeoutMs, DEFAULTS.timeoutMs);
  assert.ok(payload.prepared.slot && typeof payload.prepared.slot.resolve === "function", "the prepared request carries the slot");
  const selection = await payload.prepared.slot.resolve({ provider: "acme", model: "nested/main" });
  assert.deepEqual(selection.route, { provider: "acme", model: "nested/main" }, "an unset route follows the primary model");
  assert.deepEqual(
    selection.configure({}, { reasoning: { efforts: [{ id: "low" }, { id: "high" }] } }),
    { reasoningEffort: "low" },
    "auto picks the lowest declared effort"
  );
  assert.deepEqual(payload.prepared.messageSeqs, [1], "source message seqs are carried through");
  assert.ok(payload.prepared.system.includes("Do not include emojis"));
  assert.ok(payload.prepared.input.includes("写一个 DSH 自动重命名插件"));
  assert.deepEqual(payload.selection.route, { provider: "acme", model: "nested/main" }, "the session route is the primary model");

  // 第二次请求仍不声明共享标题槽位
  const second = makeStreamRes();
  await suggest.handler(makeReq({ sessionId: "live" }), second);
  assert.equal(ctx.__slotBinds.length, 0, "the shared title slot stays untouched across requests");
}

// ---- 4d. 自管模型路由与推理档位不依赖共享标题槽位 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => makeSession("live", ["hello"], { provider: "acme", model: "main" }) });
  services.set("webServer", makeWebServer(routes));
  const seen = [];
  ctx.__testTitleGeneration = (payload) => {
    seen.push(payload);
    return { blocks: [{ type: "text", text: "固定模型标题" }], finish: { kind: "stop" }, model: payload.selection.route };
  };
  apply(ctx, { suggestionCount: 1, provider: "provider-b", model: "m2", reasoningEffort: "high" });
  const res = makeStreamRes();
  await routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live" }), res);
  const payload = seen[0];
  const selection = await payload.prepared.slot.resolve({ provider: "acme", model: "main" });
  assert.deepEqual(selection.route, { provider: "provider-b", model: "m2" }, "the configured route overrides the primary model");
  assert.deepEqual(
    selection.configure({}, { reasoning: { efforts: [{ id: "low" }, { id: "high" }] } }),
    { reasoningEffort: "high" },
    "the configured effort is sent when the model declares it"
  );
  assert.equal(ctx.__slotBinds.length, 0, "the shared title slot is never bound");
}

// ---- 4e. 跟随辅助模型：读取全局辅助模型配置，自动档按候选可用性回退主模型 ----

{
  const run = async (auxiliaryModel, llm) => {
    const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
    services.set("sessionTitle", { register: () => () => {} });
    services.set("llm", llm);
    services.set("sessions", { get: () => makeSession("live", ["hello"], { provider: "acme", model: "main" }) });
    services.set("webServer", makeWebServer(routes));
    services.set("auxiliaryModel", auxiliaryModel);
    const seen = [];
    ctx.__testTitleGeneration = (payload) => {
      seen.push(payload);
      return { blocks: [{ type: "text", text: "辅助模型标题" }], finish: { kind: "stop" }, model: payload.selection.route };
    };
    apply(ctx, { suggestionCount: 1, modelSource: "auxiliary" });
    const res = makeStreamRes();
    await routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live" }), res);
    return seen[0];
  };

  const fixed = await run({
    config: { model: { get: () => ({ provider: "provider-b", model: "aux" }) }, candidates: [] }
  }, {});
  assert.deepEqual(fixed.selection.route, { provider: "provider-b", model: "aux" }, "a configured auxiliary model is used");

  const automatic = await run({
    config: {
      model: { get: () => "automatic" },
      candidates: [{ provider: "acme", model: "m1" }, { provider: "provider-b", model: "m2" }]
    }
  }, { isModelInCatalog: async (provider, model) => provider === "provider-b" && model === "m2" });
  assert.deepEqual(automatic.selection.route, { provider: "provider-b", model: "m2" }, "automatic picks the first available candidate");

  const fallback = await run({
    config: { model: { get: () => "automatic" }, candidates: [{ provider: "acme", model: "m1" }] }
  }, { isModelInCatalog: async () => false });
  assert.deepEqual(fallback.selection.route, { provider: "acme", model: "main" }, "automatic falls back to the primary model");
}

// ---- 4f. /config 跟随辅助模型时探测辅助模型能力 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  const probed = [];
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {
    resolveModelInfo: async (provider, model) => {
      probed.push([provider, model]);
      return { reasoning: { efforts: [{ id: "low" }] } };
    }
  });
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));
  services.set("auxiliaryModel", { config: { model: { get: () => ({ provider: "provider-b", model: "aux" }) }, candidates: [] } });
  apply(ctx, { modelSource: "auxiliary" });
  const res = makeRes();
  await routeOf(routes, "/dsh-auto-rename/config").handler(makeReq({}), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.value.modelSource, "auxiliary");
  assert.equal(res.body.value.route, null);
  assert.equal(res.body.value.reasoning.known, true);
  assert.deepEqual(res.body.value.reasoning.efforts, ["low"]);
  assert.deepEqual(probed, [["provider-b", "aux"]], "the auxiliary model capability is probed");
}

// ---- 4b. 候选标题受显示宽度约束，超长时触发一次缩短重试 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => makeSession("live", ["hello"], { provider: "acme", model: "m" }) });
  services.set("webServer", makeWebServer(routes));
  const fullTitle = "一二三四五六七八九十甲乙丙丁戊己";
  let calls = 0;
  ctx.__testTitleGeneration = () => {
    calls++;
    return {
      blocks: [{ type: "text", text: fullTitle }],
      finish: { kind: "stop" },
      model: { provider: "acme", model: "m" }
    };
  };
  apply(ctx, { suggestionCount: 1 });
  const res = makeStreamRes();
  await routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.events[0].title, "一二三四五六七八九十甲乙", "suggestions respect the display width limit");
  assert.equal(calls, 2, "an overlong suggestion triggers one shortening retry");
}

// ---- 4c. 没有可用主模型路由时逐条报错，不静默返回空候选 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => makeSession("live", ["hello"]) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, { suggestionCount: 2 });
  const res = makeStreamRes();
  await routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.events.length, 3, "two errors plus done");
  assert.ok(res.events.slice(0, 2).every((event) => event.type === "error" && /no primary route/.test(event.message)));
  assert.deepEqual(res.events[2], { type: "done" });
}

// ---- 5. 建议并行生成、先完成先流出；部分失败不丢已到达候选 ----

{
  const gates = [];
  let active = 0;
  let maxActive = 0;
  const { ctx, services, routes } = makeCtx({
    __slotBinds: [],
    __testTitleGeneration: ({ prepared }) => new Promise((resolve, reject) => {
      const index = gates.length;
      if (index >= 3) {
        reject(new Error("one model failed"));
        return;
      }
      gates.push({
        resolve: () => {
          active--;
          resolve({
            blocks: [{ type: "text", text: `Candidate ${index}` }],
            finish: { kind: "stop" },
            model: { provider: "acme", model: "test-model" },
            messageSeqs: prepared.messageSeqs
          });
        },
        reject: (error) => { active--; reject(error); }
      });
      active++;
      maxActive = Math.max(maxActive, active);
    })
  });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => makeSession("live", ["message 1", "message 2", "message 3"], { provider: "acme", model: "test-model" }) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, { suggestionCount: 3 });

  const response = makeStreamRes();
  const pending = routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live", count: 3 }), response);
  for (let attempt = 0; attempt < 20 && gates.length < 3; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.equal(gates.length, 3, "all candidate generations start before any finishes");
  assert.equal(maxActive, 3, "three model requests overlap");
  assert.equal(response.headers["content-type"], "application/x-ndjson; charset=utf-8");
  assert.equal(response.flushed, true, "headers must be flushed so the client sees them before the first title");

  gates[2].resolve();
  for (let attempt = 0; attempt < 20 && response.chunks.length < 1; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(response.events, [{ type: "title", title: "Candidate 2" }], "first completed candidate is written before slower requests finish");
  assert.equal(response.ended, false, "stream stays open while requests remain");

  gates[1].reject(new Error("one model failed"));
  for (let attempt = 0; attempt < 20 && response.chunks.length < 2; attempt++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.deepEqual(response.events[1], { type: "error", message: "one model failed" }, "failure is reported without discarding prior candidates");
  gates[0].resolve();
  await pending;
  assert.deepEqual(response.events, [
    { type: "title", title: "Candidate 2" },
    { type: "error", message: "one model failed" },
    { type: "title", title: "Candidate 0" },
    { type: "done" }
  ], "results stream in completion order and finish with done");
  assert.equal(response.ended, true);
}

// ---- 5b. 全失败仍逐条报错并以 done 收尾；未开始就失败才用 500 ----

{
  const { ctx, services, routes } = makeCtx({
    __slotBinds: [],
    __testTitleGeneration: () => { throw new Error("provider is down"); }
  });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: (id) => (id === "live" ? makeSession("live", ["hello"], { provider: "acme", model: "m" }) : undefined) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, { suggestionCount: 2 });

  const response = makeStreamRes();
  await routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live", count: 2 }), response);
  assert.deepEqual(response.events, [
    { type: "error", message: "provider is down" },
    { type: "error", message: "provider is down" },
    { type: "done" }
  ], "every failed candidate reports its own error line, then done closes the stream");

  // 会话里没有人类消息 = 还没开始写流就失败，此时仍应能用状态码表达。
  const empty = { id: "empty", snapshotEvents: () => [] };
  const failing = makeCtx({ __slotBinds: [] });
  failing.services.set("sessionTitle", { register: () => () => {} });
  failing.services.set("llm", {});
  failing.services.set("sessions", { get: (id) => (id === "empty" ? empty : undefined) });
  failing.services.set("webServer", makeWebServer(failing.routes));
  apply(failing.ctx, {});
  const plain = makeRes();
  await routeOf(failing.routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "empty" }), plain);
  assert.equal(plain.status, 500, "a failure before the stream opens still uses a status code");
  assert.match(plain.body.error, /no user message/);
}

// ---- 6. HTTP 桥的守卫与 /config 回显 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, { suggestionCount: 4, allowUnlock: false });
  const configRoute = routeOf(routes, "/dsh-auto-rename/config");
  const suggestRoute = routeOf(routes, "/dsh-auto-rename/suggest");
  assert.ok(configRoute && suggestRoute, "bridge routes must be registered");

  let res = makeRes();
  await configRoute.handler(makeReq({}, { address: "10.0.0.7" }), res);
  assert.equal(res.status, 403);

  res = makeRes();
  const crossReq = makeReq({});
  crossReq.headers["sec-fetch-site"] = "cross-site";
  await configRoute.handler(crossReq, res);
  assert.equal(res.status, 403);

  res = makeRes();
  await configRoute.handler(makeReq(undefined, { method: "GET" }), res);
  assert.equal(res.status, 405);

  res = makeRes();
  await configRoute.handler(makeReq({}), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.deepEqual(res.body.value, {
    autoRenameEnabled: DEFAULTS.autoRenameEnabled,
    modelSource: DEFAULTS.modelSource,
    provider: DEFAULTS.provider,
    model: DEFAULTS.model,
    targetCjkCharacters: DEFAULTS.targetCjkCharacters,
    targetWords: 4,
    maxInputBytes: DEFAULTS.maxInputBytes,
    maxOutputTokens: DEFAULTS.maxOutputTokens,
    timeoutMs: DEFAULTS.timeoutMs,
    suggestionCount: 4,
    allowUnlock: false,
    retryCount: DEFAULTS.retryCount,
    reasoningEffort: DEFAULTS.reasoningEffort,
    route: null,
    reasoning: {
      known: false,
      efforts: [],
      requested: "auto",
      effort: null,
      off: false,
      maxOutputTokens: REASONING_TOKEN_FLOOR
    },
    titleProvider: PROVIDER_ID
  }, "the config echo carries the effective settings and the registered provider id");

  res = makeRes();
  await configRoute.handler(makeReq({ reasoningEffort: "high" }), res);
  assert.equal(res.status, 200);
  assert.equal(res.body.value.reasoning.requested, "high", "the draft reasoning effort is echoed in the report");

  res = makeRes();
  await suggestRoute.handler(makeReq({}), res);
  assert.equal(res.status, 400);
  assert.match(res.body.error, /sessionId is required/);

  res = makeRes();
  const badReq = makeReq(undefined);
  badReq[Symbol.asyncIterator] = async function* () {
    yield Buffer.from("{not json", "utf8");
  };
  await suggestRoute.handler(badReq, res);
  assert.equal(res.status, 400);
  assert.match(res.body.error, /malformed JSON body/);

  res = makeRes();
  await suggestRoute.handler(makeReq({ sessionId: "nope" }), res);
  assert.equal(res.status, 404);
  assert.match(res.body.error, /is not live/);
}

// ---- 7. 设置写路由：白名单 + settings 服务缺席时明确报错 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  const updates = [];
  const mutations = [];
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));
  services.set("settings", {
    update: async (ns, patch) => updates.push({ ns, patch }),
    mutate: async (ns, ops) => mutations.push({ ns, ops })
  });
  apply(ctx, {});
  const settingsRoute = routeOf(routes, "/dsh-auto-rename/settings");

  let res = makeRes();
  await settingsRoute.handler(
    makeReq({ suggestionCount: 2, maxInputBytes: 2048, timeoutMs: 30000, allowUnlock: false, retryCount: 1, maxOutputTokens: 2048 }),
    res
  );
  assert.equal(res.status, 200, "a valid patch is accepted");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].ns, "dsh-auto-rename", "the namespace is this plugin's profile entry id");
  assert.deepEqual(updates[0].patch, {
    suggestionCount: 2,
    maxInputBytes: 2048,
    timeoutMs: 30000,
    allowUnlock: false,
    retryCount: 1,
    maxOutputTokens: 2048
  });

  res = makeRes();
  await settingsRoute.handler(
    makeReq({ suggestionCount: 4, evil: { nested: true }, disabled: true, inject: ["shell"], provider: "acme", model: "m" }),
    res
  );
  assert.equal(res.status, 200);
  assert.deepEqual(updates[1].patch, { suggestionCount: 4, provider: "acme", model: "m" }, "unknown keys never reach the host settings service");

  res = makeRes();
  await settingsRoute.handler(makeReq({ suggestionCount: "3", allowUnlock: "false" }), res);
  assert.equal(res.status, 400, "a patch with no valid field is rejected");
  assert.match(res.body.error, /no writable field/);
  assert.equal(updates.length, 2, "nothing was written for the rejected request");

  res = makeRes();
  await settingsRoute.handler(makeReq({ provider: "acme" }), res);
  assert.equal(res.status, 400, "a provider without a model is rejected");
  assert.equal(updates.length, 2, "half-paired routes are rejected before writing");

  res = makeRes();
  await settingsRoute.handler(makeReq({ provider: "acme", model: "" }), res);
  assert.equal(res.status, 400, "an empty model cannot be paired with a provider");
  assert.equal(updates.length, 2, "empty half-paired routes are rejected before writing");

  res = makeRes();
  await settingsRoute.handler(makeReq({ provider: "", model: "" }), res);
  assert.equal(res.status, 200, "clearing provider and model is accepted");
  assert.equal(mutations.length, 1);
  assert.deepEqual(mutations[0], {
    ns: "dsh-auto-rename",
    ops: [
      { op: "unset", path: ["provider"] },
      { op: "unset", path: ["model"] }
    ]
  }, "clearing fields uses unset operations");

  res = makeRes();
  await settingsRoute.handler(makeReq({ suggestionCount: 3, provider: "", model: "" }), res);
  assert.equal(res.status, 200);
  assert.deepEqual(mutations[1].ops, [
    { op: "set", path: ["suggestionCount"], value: 3 },
    { op: "unset", path: ["provider"] },
    { op: "unset", path: ["model"] }
  ], "mixed patches set and unset in one operation");
  assert.equal(updates.length, 2, "mixed patches do not call update");

  res = makeRes();
  await settingsRoute.handler(makeReq({ provider: "", model: "", modelSource: "auxiliary" }), res);
  assert.equal(res.status, 200);
  assert.deepEqual(mutations[2].ops, [
    { op: "set", path: ["modelSource"], value: "auxiliary" },
    { op: "unset", path: ["provider"] },
    { op: "unset", path: ["model"] }
  ], "the model source is written together with clearing provider and model");

  const bare = makeCtx({ __slotBinds: [] });
  bare.services.set("sessionTitle", { register: () => () => {} });
  bare.services.set("llm", {});
  bare.services.set("sessions", { get: () => undefined });
  bare.services.set("webServer", makeWebServer(bare.routes));
  apply(bare.ctx, {});
  const bareRes = makeRes();
  await routeOf(bare.routes, "/dsh-auto-rename/settings").handler(makeReq({ suggestionCount: 2 }), bareRes);
  assert.equal(bareRes.status, 503, "without the settings service the write fails loudly");
  assert.match(bareRes.body.error, /settings service is unavailable/);
}

// ---- 7b. 注册入口被包装，且卸载时还原 ----

{
  const { ctx, services, effects, routes } = makeCtx({ __slotBinds: [] });
  const registered = [];
  services.set("sessionTitle", { register: (provider) => { registered.push(provider); return () => {}; } });
  const before = services.get("sessionTitle").register;
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, {});
  const service = services.get("sessionTitle");
  assert.notEqual(service.register, before, "the register entry is wrapped");
  assert.equal(registered.length, 1, "one provider is registered");
  assert.equal(registered[0].id, PROVIDER_ID, "the registered provider owns the session title");
  service.register({ id: "other-provider", automatic: "first-prompt", generate: async () => ({ title: "x" }) });
  assert.equal(registered.length, 1, "other provider registrations are rejected");
  assert.equal(registered[0].automatic, "all-prompts", "auto-rename enabled uses all-prompts");
  for (const { dispose } of effects) dispose();
  assert.equal(service.register, before, "the original register is restored on unload");
}

// ---- 7b2. 已有提供方先注册时接管其条目，并在卸载时还原 ----

{
  const { ctx, services, effects, routes } = makeCtx({ __slotBinds: [] });
  const existing = { id: "other-provider", automatic: "first-prompt", generate: async () => ({ title: "x" }) };
  const registered = [];
  services.set("sessionTitle", {
    registration: { provider: existing },
    register: (provider) => { registered.push(provider); return () => {}; }
  });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));
  const config = { autoRenameEnabled: true };
  apply(ctx, config);
  assert.equal(registered.length, 0, "no second registration is attempted");
  assert.equal(existing.id, PROVIDER_ID, "the existing provider identity is taken over");
  assert.equal(existing.automatic, "all-prompts", "the cadence follows the live setting");
  config.autoRenameEnabled = false;
  assert.equal(existing.automatic, "first-prompt", "the cadence follows live config changes");
  config.autoRenameEnabled = true;
  for (const { dispose } of effects) dispose();
  assert.equal(existing.id, "other-provider", "the original provider is restored on unload");
  assert.equal(existing.automatic, "first-prompt", "the original cadence is restored on unload");
}

// ---- 7c. 卸载时释放 HTTP 路由 ----

{
  const removed = [];
  const { ctx, services, effects, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", {
    register: (route) => {
      routes.push(route);
      return () => removed.push(route.path);
    }
  });
  apply(ctx, {});
  assert.equal(routes.length, 4, "four routes are registered");
  for (const { dispose } of effects) dispose();
  assert.equal(removed.length, 4, "all routes are removed on unload");
}

// ---- 8. /refresh-title：解除手动锁定，走宿主的 refresh ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  const liveSession = { id: "live" };
  let refreshArg;
  const refreshResult = { title: "AI 生成的新标题", source: { kind: "provider", provider: "session-title-all-prompts-llm" } };
  services.set("sessionTitle", {
    register: () => {},
    refresh: (session) => { refreshArg = session; return Promise.resolve(refreshResult); }
  });
  services.set("llm", {});
  services.set("sessions", { get: (id) => (id === "live" ? liveSession : undefined) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, {});
  const route = routeOf(routes, "/dsh-auto-rename/refresh-title");
  assert.ok(route, "refresh-title route must be registered");

  let res = makeRes();
  await route.handler(makeReq({}), res);
  assert.equal(res.status, 400, "missing sessionId is rejected");

  res = makeRes();
  await route.handler(makeReq({ sessionId: "gone" }), res);
  assert.equal(res.status, 404, "a non-live session is rejected");
  assert.equal(refreshArg, undefined, "refresh must not be called for a missing session");

  res = makeRes();
  await route.handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.status, 200, "a live session is refreshed");
  assert.equal(refreshArg, liveSession, "refresh receives the live session object");
  assert.equal(res.body.value.title, refreshResult.title, "the new title is returned to the client");
  assert.equal(res.body.value.source.kind, "provider", "the new source is returned so the client can update lock state");
  assert.equal(res.body.value.source.provider, "session-title-all-prompts-llm", "the provider identifies the current title policy");
}

// refresh 抛错时返回 500，不吞成成功
{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", {
    register: () => {},
    refresh: () => Promise.reject(new Error("refresh exploded"))
  });
  services.set("llm", {});
  services.set("sessions", { get: () => ({ id: "live" }) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, {});
  const res = makeRes();
  await routeOf(routes, "/dsh-auto-rename/refresh-title").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.status, 500, "a failing refresh surfaces as 500");
  assert.match(res.body.error, /refresh exploded/);
}

// 新一次 refresh 取代旧请求时返回当前标题，不报失败
{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  const current = { title: "当前标题", source: { kind: "provider", provider: "acme" } };
  services.set("sessionTitle", {
    register: () => () => {},
    refresh: () => Promise.reject(new Error("explicit title refresh superseded older generation")),
    get: () => current
  });
  services.set("llm", {});
  services.set("sessions", { get: () => ({ id: "live" }) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, {});
  const res = makeRes();
  await routeOf(routes, "/dsh-auto-rename/refresh-title").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.status, 200, "a superseded refresh is not reported as a failure");
  assert.deepEqual(res.body.value, current, "the current title is returned");
}

// 宿主没有 refresh 能力时明确失败，不假装成功
{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => ({ id: "live" }) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, {});
  const res = makeRes();
  await routeOf(routes, "/dsh-auto-rename/refresh-title").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.status, 503, "an unsupported refresh fails loudly");
}

console.log("apply smoke ok: metadata, degrade, no provider, routes, suggestion contract, guards, config echo, settings, refresh-title");
