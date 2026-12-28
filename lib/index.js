/** Host 半边：接管会话标题生成，并提供建议、配置与解锁的本机路由。 */

import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import z from "@deepseek-ai/schemastery";
import {
  AUTO_EFFORT,
  NS,
  PROVIDER_ID,
  buildSystemPrompt,
  describeReasoning,
  frameMessages,
  pickRecentMessages,
  pickReasoningEffort,
  readVolatile,
  reasoningBudget,
  resolveConfig,
  titleFromResponse,
  DEFAULTS
} from "./config.js";
import { attemptSignal, guardedGenerate } from "./guard.js";

/**
 * 可配置项。
 *
 * 每个字段都声明 .default()，供「恢复默认」读取 schema 的基准值；
 * 默认值与 DEFAULTS 保持一致。
 *
 * .volatile() 表示字段变化不触发插件重载，可与 .default() 共存。
 */
export const Config = z.object({
  autoRenameEnabled: z.boolean().default(DEFAULTS.autoRenameEnabled).volatile(),
  modelSource: z.string().default(DEFAULTS.modelSource).volatile(),
  provider: z.string().default("").volatile(),
  model: z.string().default("").volatile(),
  targetCjkCharacters: z.number().step(1).min(1).max(400).default(DEFAULTS.targetCjkCharacters).volatile(),
  maxInputBytes: z.number().step(1).min(256).max(1048576).default(DEFAULTS.maxInputBytes).volatile(),
  maxOutputTokens: z.number().step(1).min(64).max(4096).default(DEFAULTS.maxOutputTokens).volatile(),
  timeoutMs: z.number().step(1).min(1000).max(600000).default(DEFAULTS.timeoutMs).volatile(),
  suggestionCount: z.number().step(1).min(1).max(5).default(DEFAULTS.suggestionCount).volatile(),
  allowUnlock: z.boolean().default(DEFAULTS.allowUnlock).volatile(),
  retryCount: z.number().step(1).min(0).max(1).default(DEFAULTS.retryCount).volatile(),
  reasoningEffort: z.string().default(AUTO_EFFORT).volatile()
});

export const inject = ["sessionTitle", "llm", "sessions", "webServer"];

/**
 * 在运行时解析执行层依赖，按优先级尝试三条路径。
 *
 *  1. 以宿主资源目录内的 package.json 为锚创建 createRequire。
 *  2. 从本文件逐级向上 createRequire。
 *  3. 裸标识符动态 import，作为兜底。
 *
 * 前一条失败则尝试下一条，全部失败时抛出汇总错误。
 * Windows 上绝对路径需经 pathToFileURL 转换后才能传给 import()。
 */
function loadDshModule(request) {
  const attempts = [];
  if (typeof process.resourcesPath === "string" && process.resourcesPath !== "") {
    attempts.push(() => {
      const anchor = path.join(process.resourcesPath, "app.asar", "dsh", "package.json");
      return import(pathToFileURL(createRequire(anchor).resolve(request)).href);
    });
  }
  attempts.push(() => {
    const require = createRequire(import.meta.url);
    const candidates = [import.meta.url];
    for (let up = 0; up < 6; up++) candidates.push(new URL(`../`.repeat(up + 1), import.meta.url).href);
    for (const base of candidates) {
      try {
        return import(pathToFileURL(require.resolve(request, { paths: [base] })).href);
      } catch { /* 尝试下一个基准路径 */ }
    }
    throw new Error(`cannot resolve ${request} from ${import.meta.url}`);
  });
  attempts.push(() => import(request));

  // 串起来：前一条 reject 就试下一条，全部失败则抛出汇总错误。
  return attempts.reduce(
    (chain, attempt) => chain.catch(() => attempt()),
    Promise.reject(new Error("no resolution attempt"))
  ).catch((error) => {
    throw new Error(`${NS}: cannot load ${request} (${String(error)})`);
  });
}

/** 取服务，不可用时返回 undefined。 */
function readService(ctx, name) {
  try {
    return ctx.get(name);
  } catch {
    return undefined;
  }
}

export function apply(ctx, config) {
  const sessionTitle = readService(ctx, "sessionTitle");
  const llm = readService(ctx, "llm");
  if (!sessionTitle || !llm) {
    ctx.logger.warn(`${NS}: sessionTitle or llm service unavailable; auto-rename disabled`);
    return;
  }

  // 每次请求都重读配置：volatile 字段就地更新。
  const live = () => resolveConfig(config);

  attachProvider(ctx, sessionTitle, live);
  registerBridge(ctx, live, sessionTitle);
}

/**
 * 接管标题提供方的注册入口并注册本插件提供方。
 *
 * 非本插件的注册调用被静默忽略，使后激活的其他提供方无法占用唯一名额；
 * 卸载时还原原注册函数并释放名额。
 */
function attachProvider(ctx, sessionTitle, live) {
  if (typeof sessionTitle?.register !== "function") return;
  const original = sessionTitle.register;
  const wrapped = (provider) => {
    if (provider?.id !== PROVIDER_ID) return () => {};
    return original.call(sessionTitle, provider);
  };
  sessionTitle.register = wrapped;
  ctx.effect(() => () => {
    if (sessionTitle.register === wrapped) sessionTitle.register = original;
  });
  const existing = sessionTitle.registration?.provider;
  if (existing !== undefined && existing !== null && existing.id !== PROVIDER_ID) {
    const own = createProvider(ctx, live);
    const saved = {
      id: existing.id,
      automatic: Object.getOwnPropertyDescriptor(existing, "automatic"),
      generate: existing.generate
    };
    existing.id = own.id;
    Object.defineProperty(existing, "automatic", {
      configurable: true,
      enumerable: saved.automatic?.enumerable ?? true,
      get() { return own.automatic; }
    });
    existing.generate = own.generate;
    ctx.effect(() => () => {
      existing.id = saved.id;
      if (saved.automatic === undefined) delete existing.automatic;
      else Object.defineProperty(existing, "automatic", saved.automatic);
      existing.generate = saved.generate;
    });
    return;
  }
  ctx.effect(() => {
    return sessionTitle.register(createProvider(ctx, live));
  }, `${NS}: title provider`);
}

/** 构造本插件的标题提供方：节拍随配置实时切换，生成走防护链路。 */
function createProvider(ctx, live) {
  const provider = {
    id: PROVIDER_ID,
    get automatic() {
      try { return live().autoRenameEnabled ? "all-prompts" : "first-prompt"; }
      catch { return "all-prompts"; }
    },
    async generate(request) {
      const resolved = live();
      const mode = resolved.reasoningEffort ?? AUTO_EFFORT;
      const modelInfo = await probeModelInfo(ctx, resolved.route, attemptSignal(request.signal, PROBE_TIMEOUT_MS));
      const maxTokens = reasoningBudget(modelInfo, resolved.maxOutputTokens, mode);
      const count = provider.automatic === "first-prompt" ? 1 : SUGGEST_SOURCE_MESSAGES;
      const selected = pickRecentMessages(request.messages, count, resolved.maxInputBytes);
      if (selected.length === 0) throw new Error(`${NS}: this session has no user message to name it from`);
      const messageSeqs = selected.map((message) => message.seq);
      const anchor = request.currentTitle?.source?.kind === "provider" ? request.currentTitle.title : undefined;
      const slot = createPinnedSlot(ctx, resolved, mode);
      const prepared = {
        slot,
        maxTokens,
        system: buildSystemPrompt(resolved, anchor !== undefined),
        input: frameMessages(selected, anchor),
        messageSeqs
      };
      return guardedGenerate(async (attemptRequest) => {
        const mod = await loadDshModule("@deepseek-ai/dsh-session-title-llm");
        const execution = mod.resolveSessionTitleLlmConfig({
          maxInputBytes: resolved.maxInputBytes,
          maxOutputTokens: maxTokens,
          timeoutMs: resolved.timeoutMs
        });
        const response = await mod.executeSessionTitleLlm(ctx, execution, attemptRequest, PROVIDER_ID, {
          slot,
          system: prepared.system,
          input: prepared.input,
          messageSeqs
        });
        return { title: titleFromResponse(response), messageSeqs, model: response.model };
      }, request, createGuardDeps(ctx, PROVIDER_ID, live, prepared));
    }
  };
  return provider;
}

/** 组装防护执行所需的依赖与配置读取入口。 */
function createGuardDeps(ctx, titleProvider, getConfig, prepared) {
  return {
    ctx,
    titleProvider,
    loadModule: () => loadDshModule("@deepseek-ai/dsh-session-title-llm"),
    getConfig,
    prepared
  };
}

/** 模型能力探测的超时上限。 */
const PROBE_TIMEOUT_MS = 5000;

/** 探测模型能力；失败返回 undefined，不阻断命名。 */
async function probeModelInfo(ctx, route, signal) {
  if (route === undefined) return undefined;
  const llm = readService(ctx, "llm");
  if (llm === undefined || typeof llm.resolveModelInfo !== "function") return undefined;
  try {
    return await llm.resolveModelInfo(route.provider, route.model, signal);
  } catch {
    return undefined;
  }
}

/**
 * 解析宿主全局辅助模型：指定了路由就用它；自动档按候选顺序取第一个可用项，否则回退主模型。
 */
async function resolveAuxiliaryRoute(ctx, primary, signal) {
  const service = readService(ctx, "auxiliaryModel");
  const config = service?.config;
  if (config === undefined) return primary;
  const selected = readVolatile(config.model);
  if (selected !== undefined && selected !== null && selected !== "automatic") {
    if (typeof selected === "object" && typeof selected.provider === "string" && typeof selected.model === "string"
      && selected.provider !== "" && selected.model !== "") {
      return { provider: selected.provider, model: selected.model };
    }
    return primary;
  }
  if (selected !== "automatic") return primary;
  const candidates = Array.isArray(config.candidates) ? config.candidates : [];
  const llm = readService(ctx, "llm");
  if (llm === undefined || typeof llm.isModelInCatalog !== "function") return primary;
  for (const candidate of candidates) {
    if (signal?.aborted === true) return primary;
    if (candidate === null || typeof candidate !== "object" || typeof candidate.provider !== "string" || typeof candidate.model !== "string") continue;
    try {
      if (await llm.isModelInCatalog(candidate.provider, candidate.model)) {
        return { provider: candidate.provider, model: candidate.model };
      }
    } catch {
      // 单个候选查询失败时继续看下一个候选。
    }
  }
  return primary;
}

/** 选择 /config 要探测的路由：草稿优先，其次生效配置；辅助模型按全局辅助模型解析。 */
async function pickProbeRoute(ctx, resolved, body, signal) {
  const request = body !== null && typeof body === "object" && !Array.isArray(body) ? body : undefined;
  const source = typeof request?.modelSource === "string" ? request.modelSource : undefined;
  const provider = typeof request?.provider === "string" ? request.provider.trim() : "";
  const model = typeof request?.model === "string" ? request.model.trim() : "";
  if (source === "auxiliary") return await resolveAuxiliaryRoute(ctx, undefined, signal);
  if (provider !== "" && model !== "") return { provider, model };
  if (source === "primary") return undefined;
  if (resolved.modelSource === "auxiliary") return await resolveAuxiliaryRoute(ctx, undefined, signal);
  return resolved.route;
}

/**
 * 构造标题模型槽位：按 modelSource 解析配置模型、辅助模型或当前会话的主模型。
 *
 * 槽位只返回路由与推理档位策略；跟随辅助模型时读取宿主的全局辅助模型设置。
 */
function createPinnedSlot(ctx, resolved, mode) {
  return {
    async resolve(primary, signal) {
      signal?.throwIfAborted();
      const fallback = typeof primary === "function" ? await primary() : primary;
      let target;
      if (resolved.modelSource === "auxiliary") {
        target = await resolveAuxiliaryRoute(ctx, fallback, signal);
      } else if (resolved.modelSource === "custom") {
        target = resolved.route;
      } else {
        target = fallback;
      }
      if (target === undefined || target === null) {
        throw new Error(`${NS}: no primary route is available for naming`);
      }
      return {
        route: { provider: target.provider, model: target.model },
        configure(controls, info) {
          const effort = pickReasoningEffort(info, mode);
          return effort === undefined ? controls : { ...controls, reasoningEffort: effort };
        }
      };
    },
  };
}

/** 建议路径：与标题防护共用重试、预算放大与输出宽度约束。 */
async function generateTitle(ctx, resolved, request, selectedMessages) {
  const messageSeqs = selectedMessages.map((message) => message.seq);
  const mode = resolved.reasoningEffort ?? AUTO_EFFORT;
  const modelInfo = await probeModelInfo(ctx, resolved.route, attemptSignal(request.signal, PROBE_TIMEOUT_MS));
  const maxTokens = reasoningBudget(modelInfo, resolved.maxOutputTokens, mode);
  const slot = createPinnedSlot(ctx, resolved, mode);
  const prepared = {
    slot,
    maxTokens,
    system: buildSystemPrompt(resolved),
    input: frameMessages(selectedMessages),
    messageSeqs
  };
  return guardedGenerate(async (attemptRequest) => {
    const mod = await loadDshModule("@deepseek-ai/dsh-session-title-llm");
    const execution = mod.resolveSessionTitleLlmConfig({
      maxInputBytes: resolved.maxInputBytes,
      maxOutputTokens: maxTokens,
      timeoutMs: resolved.timeoutMs
    });
    const response = await mod.executeSessionTitleLlm(ctx, execution, attemptRequest, PROVIDER_ID, {
      slot,
      system: prepared.system,
      input: prepared.input,
      messageSeqs
    });
    return { title: titleFromResponse(response), messageSeqs, model: response.model };
  }, request, createGuardDeps(ctx, PROVIDER_ID, () => resolved, prepared));
}

/** 只接受本机来源，避免把调用接口暴露给任意网页。 */
function isLoopbackRequest(request) {
  const address = request.socket?.remoteAddress;
  if (address !== "127.0.0.1" && address !== "::1" && address !== "::ffff:127.0.0.1") return false;
  const host = request.headers?.host;
  if (typeof host !== "string") return false;
  let hostUrl;
  try {
    hostUrl = new URL("http://" + host);
  } catch {
    return false;
  }
  if (hostUrl.hostname !== "127.0.0.1" && hostUrl.hostname !== "localhost" && hostUrl.hostname !== "[::1]") return false;
  if (request.headers["sec-fetch-site"] === "cross-site") return false;
  const origin = request.headers.origin;
  if (origin === undefined) return true;
  try {
    return new URL(origin).host === hostUrl.host;
  } catch {
    return false;
  }
}

function writeJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

/** 处理器内部出错时的响应：只带错误消息，状态码固定 500。 */
function fail(res, error) {
  writeJson(res, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
}

/**
 * 以 NDJSON 流式写出：每行一个 JSON 对象。
 *
 * 响应头在首行之前发出；之后每条候选写出一行，客户端可逐条渲染，
 * 无需等待最慢的一条。头发出之后的错误只能用一行 {type:"error"} 表达。
 */
function openNdjson(res) {
  res.writeHead(200, {
    "content-type": "application/x-ndjson; charset=utf-8",
    // no-transform 使中间件跳过压缩：压缩会把逐行写出的数据攒成一块，
    // 客户端的逐条渲染退化为一次性出现。
    "cache-control": "no-store, no-transform",
    // 关闭代理层的响应缓冲。
    "x-accel-buffering": "no"
  });
  // writeHead 只记录状态，不写 socket：不 flush 时客户端要等第一次 write
  // 才能拿到响应头，fetch() 会挂起。flush 之后 headersSent 为 true，
  // 据此判定流已开始。
  if (typeof res.flushHeaders === "function") res.flushHeaders();
  return (event) => {
    res.write(JSON.stringify(event) + "\n");
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  if (chunks.length === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return undefined;
  }
}

/**
 * 按白名单与类型过滤可写字段，这是写入前的信任边界。
 *
 * 请求来自浏览器，可能携带任意键；白名单与类型检查在写入前完成，
 * 不合法的值直接丢弃。
 */
function pickWritableConfig(body) {
  const set = {};
  const unset = [];
  if (typeof body.allowUnlock === "boolean") set.allowUnlock = body.allowUnlock;
  if (typeof body.autoRenameEnabled === "boolean") set.autoRenameEnabled = body.autoRenameEnabled;
  for (const field of ["suggestionCount", "targetCjkCharacters", "maxInputBytes", "maxOutputTokens", "timeoutMs", "retryCount"]) {
    const value = body[field];
    if (typeof value === "number" && Number.isFinite(value)) set[field] = value;
  }
  if (typeof body.reasoningEffort === "string" && body.reasoningEffort.trim() !== "") {
    set.reasoningEffort = body.reasoningEffort.trim();
  }
  if (typeof body.modelSource === "string" && ["primary", "auxiliary", "custom"].includes(body.modelSource)) {
    set.modelSource = body.modelSource;
  }
  for (const field of ["provider", "model"]) {
    const value = body[field];
    if (typeof value !== "string") continue;
    if (value.trim() === "") unset.push(field);
    else set[field] = value.trim();
  }
  return { set, unset };
}

/** HTTP 路由：/suggest 提供建议，/config 回显配置，/refresh-title 解除手动标题的固定。 */
function registerBridge(ctx, live, sessionTitle) {
  const webServer = readService(ctx, "webServer");
  if (!webServer || typeof webServer.register !== "function") return;

  const guard = (req, res) => {
    if (!isLoopbackRequest(req)) {
      writeJson(res, 403, { error: "loopback requests only" });
      return false;
    }
    if (req.method !== "POST") {
      writeJson(res, 405, { error: `method not allowed: ${req.method ?? ""}` });
      return false;
    }
    return true;
  };

  const routes = [
    {
      kind: "exact",
      path: `/${NS}/config`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        try {
          const resolved = live();
          const body = await readJsonBody(req);
          const probe = await pickProbeRoute(ctx, resolved, body, AbortSignal.timeout(PROBE_TIMEOUT_MS));
          const modelInfo = await probeModelInfo(ctx, probe, AbortSignal.timeout(PROBE_TIMEOUT_MS));
          const mode = typeof body?.reasoningEffort === "string" && body.reasoningEffort.trim() !== ""
            ? body.reasoningEffort.trim()
            : resolved.reasoningEffort ?? AUTO_EFFORT;
          writeJson(res, 200, {
            ok: true,
            value: {
              ...resolved,
              route: resolved.route ?? null,
              reasoning: describeReasoning(modelInfo, resolved.maxOutputTokens, mode),
              titleProvider: PROVIDER_ID
            }
          });
        } catch (error) {
          fail(res, error);
        }
      }
    },
    {
      /**
       * 通过 HTTP 路由写配置，供设置面板使用。
       *
       * 通过 settings 服务写入或清除配置字段，namespace 为 NS。
       * 字段是 volatile 的，写入后下一次请求即生效，无需重启或重新挂载。
       */
      kind: "exact",
      path: `/${NS}/settings`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined || typeof body !== "object" || body === null || Array.isArray(body)) {
          writeJson(res, 400, { ok: false, error: "malformed JSON body" });
          return;
        }
        const providerField = typeof body.provider === "string" ? body.provider.trim() : undefined;
        const modelField = typeof body.model === "string" ? body.model.trim() : undefined;
        if ((providerField === undefined) !== (modelField === undefined)
          || (providerField !== undefined && (providerField === "") !== (modelField === ""))) {
          writeJson(res, 400, { ok: false, error: "provider and model must be configured together" });
          return;
        }
        const { set, unset } = pickWritableConfig(body);
        if (Object.keys(set).length === 0 && unset.length === 0) {
          writeJson(res, 400, { ok: false, error: "no writable field in the request" });
          return;
        }
        const settings = readService(ctx, "settings");
        if (!settings || (typeof settings.update !== "function" && typeof settings.mutate !== "function")) {
          // settings 服务不可用时明确报错，而非假装保存成功。
          writeJson(res, 503, { ok: false, error: "the host settings service is unavailable" });
          return;
        }
        if (unset.length > 0 && typeof settings.mutate !== "function") {
          writeJson(res, 501, { ok: false, error: "this host cannot clear a field; upgrade the host to reset provider/model" });
          return;
        }
        try {
          if (unset.length > 0) {
            const ops = [
              ...Object.entries(set).map(([field, value]) => ({ op: "set", path: [field], value })),
              ...unset.map((field) => ({ op: "unset", path: [field] }))
            ];
            await settings.mutate(NS, ops);
          } else {
            await settings.update(NS, set);
          }
          const resolved = live();
          writeJson(res, 200, { ok: true, value: { ...resolved, route: resolved.route ?? null } });
        } catch (error) {
          fail(res, error);
        }
      }
    },
    {
      kind: "exact",
      path: `/${NS}/suggest`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined) {
          writeJson(res, 400, { ok: false, error: "malformed JSON body" });
          return;
        }
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (sessionId === "") {
          writeJson(res, 400, { ok: false, error: "sessionId is required" });
          return;
        }
        try {
          const resolved = live();
          const session = readService(ctx, "sessions")?.get?.(sessionId);
          if (session === undefined) {
            writeJson(res, 404, { ok: false, error: `session "${sessionId}" is not live` });
            return;
          }
          // 流打开（writeHead + flushHeaders）后不能再改状态码，
          // 因此开流前完成所有可预见的失败判定：源消息为空等
          // 错误仍需用 500 表达，否则客户端只会收到 200 加一行 error。
          const plan = prepareSuggestions(resolved, session, body.count);
          const write = openNdjson(res);
          await suggestTitles(
            ctx,
            resolved,
            session,
            plan,
            (title) => write({ type: "title", title }),
            (message) => write({ type: "error", message })
          );
          write({ type: "done" });
          res.end();
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (res.headersSent === true || res.writableEnded === true) {
            // 流已经开始：只能把失败作为一行补下去，再收尾。
            try {
              res.write(JSON.stringify({ type: "error", message }) + "\n");
              res.write(JSON.stringify({ type: "done" }) + "\n");
            } catch { /* 客户端已断开，没有可写的通道 */ }
            res.end();
            return;
          }
          fail(res, message);
        }
      }
    },
    {
      /**
       * 解除手动标题的固定：把 source.kind 从 user 交还给自动命名体系。
       *
       * 宿主在标题来源为 user 时会跳过自动命名，refresh 是唯一的显式解除入口。
       * 有可用 provider 且会话有输入时，它会重新生成一条 provider 标题；
       * 否则落到 fallback 标题。调用方依据返回的 source.kind 判断结果。
       */
      kind: "exact",
      path: `/${NS}/refresh-title`,
      handler: async (req, res) => {
        if (!guard(req, res)) return;
        const body = await readJsonBody(req);
        if (body === undefined || typeof body !== "object" || body === null || Array.isArray(body)) {
          writeJson(res, 400, { ok: false, error: "malformed JSON body" });
          return;
        }
        const sessionId = typeof body.sessionId === "string" ? body.sessionId : "";
        if (sessionId === "") {
          writeJson(res, 400, { ok: false, error: "sessionId is required" });
          return;
        }
        if (typeof sessionTitle?.refresh !== "function") {
          writeJson(res, 503, { ok: false, error: "session-title refresh is unavailable" });
          return;
        }
        const session = readService(ctx, "sessions")?.get?.(sessionId);
        try {
          if (session === undefined) {
            writeJson(res, 404, { ok: false, error: `session "${sessionId}" is not live` });
            return;
          }
          const value = await sessionTitle.refresh(session);
          writeJson(res, 200, { ok: true, value });
        } catch (error) {
          // 新一次 refresh 已接管时，旧请求被取消不算失败。
          if (error instanceof Error && error.message.includes("superseded")) {
            writeJson(res, 200, { ok: true, value: sessionTitle.get?.(session) });
            return;
          }
          fail(res, error);
        }
      }
    }
  ];

  ctx.effect(() => {
    const disposers = routes.map((route) => webServer.register(route));
    return () => {
      for (const dispose of disposers) dispose();
    };
  });
}

/** 建议路径使用的源消息条数。 */
const SUGGEST_SOURCE_MESSAGES = 3;

/**
 * 在开流前确定条数、源消息与路由。
 *
 * 单独抽出是为了保证顺序：这些校验失败时仍能用 HTTP 状态码表达，
 * 流一旦打开就只剩 error 行。这样 suggestTitles 只负责并发生成。
 */
function prepareSuggestions(resolved, session, count) {
  const total = Math.max(1, Math.min(resolved.suggestionCount, Number(count) || resolved.suggestionCount));
  const messages = pickRecentMessages(
    collectUserMessages(session),
    SUGGEST_SOURCE_MESSAGES,
    resolved.maxInputBytes
  );
  if (messages.length === 0) throw new Error(`${NS}: this session has no user message to name it from`);
  return {
    total,
    messages,
    route: latestRoute(session)
  };
}

/**
 * 并行生成 N 条候选，每条完成即交给回调。
 *
 * Promise.all 只用于等待全部结束，不参与结果收集：
 * 每条候选一 settle 就分别调用 onTitle 或 onError，回调顺序即完成顺序。
 * 若先收集数组再统一返回，首条候选会被最慢的一条拖住，逐条显示就失去意义。
 */
async function suggestTitles(ctx, resolved, session, plan, onTitle, onError) {
  await Promise.all(Array.from({ length: plan.total }, async () => {
    const request = {
      session: silentSession(session),
      messages: plan.messages,
      route: plan.route
      // 超时由每次尝试自己生成的信号负责，不设外层 signal。
    };
    try {
      const result = await generateTitle(ctx, resolved, request, plan.messages);
      onTitle(result.title);
    } catch (error) {
      onError(error instanceof Error ? error.message : String(error));
    }
  }));
}

/**
 * 建议路径使用的会话视图，屏蔽 append。
 *
 * 执行层会向 session 追加审计事件，屏蔽后可避免重复触发时堆积日志。
 * 执行层只用到 session 的 id 与 append：id 保留，用于路由与遥测。
 */
function silentSession(session) {
  return {
    id: session.id,
    append() {}
  };
}

/**
 * 从会话事件中提取人类文本消息，形状为 { seq, text }。
 */
function collectUserMessages(session) {
  const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
  const out = [];
  for (const event of events) {
    if (event?.type !== "user/message") continue;
    if (event.data?.source?.kind !== "user") continue;
    const blocks = Array.isArray(event.data.content) ? event.data.content : [];
    const text = blocks
      .filter((block) => block?.type === "text")
      .map((block) => block.text)
      .join("\n");
    if (text.trim() === "") continue;
    out.push({ seq: event.seq, text });
  }
  return out;
}

/** 从会话事件中反推最近一次请求使用的模型路由。 */
function latestRoute(session) {
  const events = typeof session.snapshotEvents === "function" ? session.snapshotEvents() : [];
  for (let index = events.length - 1; index >= 0; index--) {
    const config = events[index]?.type === "request/header" ? events[index].data?.header?.config : undefined;
    if (config?.provider && config?.model) return { provider: config.provider, model: config.model };
  }
  return undefined;
}

export const name = NS;
