/**
 * apply() 冒烟测试：用假的 ctx 把 host 半边跑一遍，验证
 *  - 服务缺失时不抛错（降级）
 *  - 不注册标题 provider，只提供 HTTP 桥
 *  - HTTP 桥路由的 kind/path 正确，且拒绝非 POST 与非本机来源
 *  - 建议路由能走通（执行层用替身，契约对齐 0.4.0）
 *
 * 这一步不需要 DSH 在跑，是「改完先证明接线对」的最小成本手段。
 * 依赖：schemastery 在本地链接可用。
 */

import assert from "node:assert/strict";
import { apply, Config, inject, name } from "../lib/index.js";
import { DEFAULTS, SUGGEST_MAX_OUTPUT_TOKENS } from "../lib/config.js";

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
function makeReq(body, { address = "127.0.0.1", host = "127.0.0.1:19387", method = "POST" } = {}) {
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
  "maxInputBytes",
  "timeoutMs",
  "suggestionCount",
  "allowUnlock"
], "the config schema must expose exactly the user-facing fields");

// 每个字段都必须带 .default() 且 volatile：默认值与 DEFAULTS 一致。
{
  const expectedDefaults = {
    maxInputBytes: DEFAULTS.maxInputBytes,
    timeoutMs: DEFAULTS.timeoutMs,
    suggestionCount: DEFAULTS.suggestionCount,
    allowUnlock: DEFAULTS.allowUnlock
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

// ---- 3. 正常路径：不注册 provider，只注册路由 ----

{
  const { ctx, services, warns, routes } = makeCtx({ __slotBinds: [] });
  const registered = [];
  services.set("sessionTitle", { register: (provider) => registered.push(provider) });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));

  apply(ctx, {});
  assert.equal(warns.length, 0, "healthy path must not warn");
  assert.equal(registered.length, 0, "the plugin must not register a title provider");
  assert.equal(ctx.__slotBinds.length, 0, "the slot is bound lazily on the first suggestion request");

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

// ---- 4. 建议路径走通全链路（执行层替身对齐 0.4.0 契约） ----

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
  assert.equal(registered.length, 0, "suggestion generation never registers a provider");
  assert.deepEqual(res.events, [{ type: "title", title: "插件标题建议" }, { type: "done" }]);
  assert.equal(ctx.__slotBinds.length, 1, "the title slot is bound once");
  assert.equal(ctx.__slotBinds[0], "builtin", "the slot is declared on the built-in page");

  const payload = seen[0];
  assert.equal(payload.titleProvider, "dsh-auto-rename");
  assert.deepEqual(Object.keys(payload.config).sort(), ["maxInputBytes", "maxOutputTokens", "timeoutMs"]);
  assert.equal(payload.config.maxOutputTokens, SUGGEST_MAX_OUTPUT_TOKENS, "reasoning headroom is passed as the output cap");
  assert.equal(payload.config.maxInputBytes, DEFAULTS.maxInputBytes);
  assert.equal(payload.config.timeoutMs, DEFAULTS.timeoutMs);
  assert.ok(payload.prepared.slot && typeof payload.prepared.slot.resolve === "function", "the prepared request carries the slot");
  assert.deepEqual(payload.prepared.messageSeqs, [1], "source message seqs are carried through");
  assert.ok(payload.prepared.system.includes("Do not include emojis"));
  assert.ok(payload.prepared.input.includes("写一个 DSH 自动重命名插件"));
  assert.deepEqual(payload.selection.route, { provider: "acme", model: "nested/main" }, "the session route is the primary model");

  // 第二次请求复用同一槽位，不重复声明
  const second = makeStreamRes();
  await suggest.handler(makeReq({ sessionId: "live" }), second);
  assert.equal(ctx.__slotBinds.length, 1, "the slot binding is cached across requests");
}

// ---- 4b. 候选标题不截断，原样交给界面 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => makeSession("live", ["hello"], { provider: "acme", model: "m" }) });
  services.set("webServer", makeWebServer(routes));
  const fullTitle = "一二三四五六七八九十甲乙丙丁戊己";
  ctx.__testTitleGeneration = () => ({
    blocks: [{ type: "text", text: fullTitle }],
    finish: { kind: "stop" },
    model: { provider: "acme", model: "m" }
  });
  apply(ctx, {});
  const res = makeStreamRes();
  await routeOf(routes, "/dsh-auto-rename/suggest").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.events[0].title, fullTitle, "suggestions are returned verbatim, not truncated");
}

// ---- 4c. 没有可用主模型路由时逐条报错，不静默返回空候选 ----

{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => {} });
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
  services.set("sessionTitle", { register: () => {} });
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
  services.set("sessionTitle", { register: () => {} });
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
  failing.services.set("sessionTitle", { register: () => {} });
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
  services.set("sessionTitle", { register: () => {} });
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
    maxInputBytes: DEFAULTS.maxInputBytes,
    timeoutMs: DEFAULTS.timeoutMs,
    suggestionCount: 4,
    allowUnlock: false
  }, "the config echo carries only the enhancement settings when no provider is registered");

  // 当前注册的标题提供方随 /config 回显（不依赖会话历史里的旧标题事件）
  const active = makeCtx({ __slotBinds: [] });
  active.services.set("sessionTitle", {
    register: () => {},
    registration: { provider: { id: "session-title-all-prompts-llm" } }
  });
  active.services.set("llm", {});
  active.services.set("sessions", { get: () => undefined });
  active.services.set("webServer", makeWebServer(active.routes));
  apply(active.ctx, {});
  const activeRes = makeRes();
  await routeOf(active.routes, "/dsh-auto-rename/config").handler(makeReq({}), activeRes);
  assert.equal(activeRes.status, 200);
  assert.equal(activeRes.body.value.titleProvider, "session-title-all-prompts-llm", "the active provider is exposed live");

  // 优先从 Loader 的已激活条目判断官方策略（服务实例未必暴露 registration）
  const viaLoader = makeCtx({ __slotBinds: [] });
  viaLoader.services.set("sessionTitle", { register: () => {} });
  viaLoader.services.set("loader", {
    entries: () => [
      { options: { id: "session-title-llm" }, fiber: undefined },
      { options: { id: "optional-session-title-all-prompts" }, fiber: { state: "active" } }
    ]
  });
  viaLoader.services.set("llm", {});
  viaLoader.services.set("sessions", { get: () => undefined });
  viaLoader.services.set("webServer", makeWebServer(viaLoader.routes));
  apply(viaLoader.ctx, {});
  const loaderRes = makeRes();
  await routeOf(viaLoader.routes, "/dsh-auto-rename/config").handler(makeReq({}), loaderRes);
  assert.equal(
    loaderRes.body.value.titleProvider,
    "session-title-all-prompts-llm",
    "the active official bundle entry wins over the disabled built-in row"
  );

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
  services.set("sessionTitle", { register: () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => undefined });
  services.set("webServer", makeWebServer(routes));
  services.set("settings", {
    update: async (ns, patch) => updates.push({ ns, patch })
  });
  apply(ctx, {});
  const settingsRoute = routeOf(routes, "/dsh-auto-rename/settings");

  let res = makeRes();
  await settingsRoute.handler(
    makeReq({ suggestionCount: 2, maxInputBytes: 2048, timeoutMs: 30000, allowUnlock: false }),
    res
  );
  assert.equal(res.status, 200, "a valid patch is accepted");
  assert.equal(updates.length, 1);
  assert.equal(updates[0].ns, "dsh-auto-rename", "the namespace is this plugin's profile entry id");
  assert.deepEqual(updates[0].patch, {
    suggestionCount: 2,
    maxInputBytes: 2048,
    timeoutMs: 30000,
    allowUnlock: false
  });

  res = makeRes();
  await settingsRoute.handler(
    makeReq({ suggestionCount: 4, evil: { nested: true }, disabled: true, inject: ["shell"], provider: "acme", model: "m" }),
    res
  );
  assert.equal(res.status, 200);
  assert.deepEqual(updates[1].patch, { suggestionCount: 4 }, "unknown keys never reach the host settings service");

  res = makeRes();
  await settingsRoute.handler(makeReq({ suggestionCount: "3", allowUnlock: "false" }), res);
  assert.equal(res.status, 400, "a patch with no valid field is rejected");
  assert.match(res.body.error, /no writable field/);
  assert.equal(updates.length, 2, "nothing was written for the rejected request");

  const bare = makeCtx({ __slotBinds: [] });
  bare.services.set("sessionTitle", { register: () => {} });
  bare.services.set("llm", {});
  bare.services.set("sessions", { get: () => undefined });
  bare.services.set("webServer", makeWebServer(bare.routes));
  apply(bare.ctx, {});
  const bareRes = makeRes();
  await routeOf(bare.routes, "/dsh-auto-rename/settings").handler(makeReq({ suggestionCount: 2 }), bareRes);
  assert.equal(bareRes.status, 503, "without the settings service the write fails loudly");
  assert.match(bareRes.body.error, /settings service is unavailable/);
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

// 宿主没有 refresh 能力时明确失败，不假装成功
{
  const { ctx, services, routes } = makeCtx({ __slotBinds: [] });
  services.set("sessionTitle", { register: () => {} });
  services.set("llm", {});
  services.set("sessions", { get: () => ({ id: "live" }) });
  services.set("webServer", makeWebServer(routes));
  apply(ctx, {});
  const res = makeRes();
  await routeOf(routes, "/dsh-auto-rename/refresh-title").handler(makeReq({ sessionId: "live" }), res);
  assert.equal(res.status, 503, "an unsupported refresh fails loudly");
}

console.log("apply smoke ok: metadata, degrade, no provider, routes, suggestion contract, guards, config echo, settings, refresh-title");
