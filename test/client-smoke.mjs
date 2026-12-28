/**
 * Client 半边冒烟：不启动 GUI，用假 ctx 跑 lib/client.js 的 apply()，
 * 专门守住「顶部按钮静默消失」这一类故障。
 *
 * 背景：conversation.session.header.actions 是 session 作用域的 list 槽，
 * entry 在渲染期抛错会被 SlotErrorBoundary 吞掉并 abdicate（按钮消失、不报错），
 * 而 GUI 拿不到渲染进程 console。所以这里断言：
 *   1. inject 在任何 sessions 状态下都不抛（读不到标题只影响初值）；
 *   2. 注册形状（name / id / order / locale）与组件、模块 inject 声明齐全；
 *   3. 注册失败时状态落到 headerStatusStore（设置卡片会显示），而不是抛穿 apply。
 *
 * client.js 是 window.__ModuleLoader__.load({id, factory}) 的形态，所以先用
 * new Function("window", src) 求值，再取 factory 里的 exports。
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// client 用全局定时器轮询等待服务；替身让轮询立刻跑一次就停，不真的挂定时器。
globalThis.setInterval = (fn) => {
  fn();
  return 0;
};
globalThis.clearInterval = () => {};

const SOURCE = fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "client.js"), "utf8");

function loadClient() {
  const loaded = [];
  const styleTags = [];
  const window = {
    prefersReducedMotion: false,
    matchMedia: () => ({ matches: window.prefersReducedMotion }),
    __ModuleLoader__: {
      load: (definition) => {
        loaded.push(definition);
      }
    }
  };
  const document = {
    head: { appendChild: (tag) => styleTags.push(tag) },
    createElement: () => ({ dataset: {}, textContent: "" }),
    querySelector: (selector) => {
      const id = selector.match(/"(.*)"/)?.[1];
      return styleTags.find((tag) => tag.dataset.pluginCss === id) ?? null;
    }
  };
  globalThis.document = document;
  new Function("window", SOURCE)(window);
  assert.equal(loaded.length, 1, "client.js must call __ModuleLoader__.load exactly once");
  const [definition] = loaded;
  assert.equal(definition.id, "dsh-auto-rename", "module id is the package name");
  const exports = definition.factory(makeRequire(window));
  return { exports, render: window.__renderComponent, window, styleTags };
}

/**
 * SettingsFormModel 的严格替身。
 *
 * 替身严格校验 scope 必须提供 getSnapshot/subscribe/mutate，快照需带
 * status/value/base/revision/writable，缺任一项当场抛错。
 */
class FakeSettingsFormModel {
  specs;
  staged = new Map();
  listeners = new Set();
  constructor(scope, specs) {
    for (const method of ["getSnapshot", "subscribe", "mutate"]) {
      if (typeof scope?.[method] !== "function") {
        throw new TypeError(`SettingsFormModel needs scope.${method}() — got ${scope?.[method]}`);
      }
    }
    const snapshot = scope.getSnapshot();
    for (const field of ["status", "value", "revision", "writable"]) {
      if (!(field in snapshot)) throw new TypeError(`scope snapshot must carry "${field}"`);
    }
    this.scope = scope;
    this.specs = specs;
    this.unsubscribe = scope.subscribe(() => this.publish());
  }
  bind(project) {
    const store = { value: project(), listeners: new Set() };
    store.getSnapshot = () => store.value;
    store.subscribe = (listener) => {
      store.listeners.add(listener);
      return () => store.listeners.delete(listener);
    };
    store.set = (next) => {
      store.value = next;
      for (const listener of store.listeners) listener();
    };
    this.listeners.add(() => store.set(project()));
    return store;
  }
  publish() {
    for (const listener of this.listeners) listener();
  }
  shell() {
    const snapshot = this.scope.getSnapshot();
    const invalid = [...this.staged.entries()].some(([name, text]) => {
      const spec = this.specs.find((entry) => entry.field === name);
      return spec !== undefined && spec.parse(text) === undefined;
    });
    return {
      available: snapshot.status === "ready",
      writable: snapshot.writable === true,
      dirty: this.staged.size > 0,
      invalid: invalid,
      saving: false,
      failed: false
    };
  }
  field(name) {
    const spec = this.specs.find((entry) => entry.field === name);
    if (spec === undefined) throw new Error(`card has no field ${name}`);
    if (!this.staged.has(name)) {
      return { text: spec.format(this.scope.getSnapshot().value?.[name]), overridden: false, invalid: false };
    }
    const text = this.staged.get(name);
    const write = spec.parse(text);
    return { text, overridden: write?.kind === "set", invalid: write === undefined };
  }
  actions() {
    return {
      edit: (field, text) => {
        this.staged.set(field, text);
        this.publish();
      },
      resetField: (field) => {
        this.staged.delete(field);
        this.publish();
      },
      save: () => {
        this.saved = (this.saved ?? 0) + 1;
      },
      discard: () => {
        this.staged.clear();
        this.publish();
      }
    };
  }
  dispose() {
    this.unsubscribe();
  }
}

function makeRequire(window) {
  const noop = () => {};
  const hookSlots = new Map();
  let activeHooks;
  /**
   * 渲染一个组件，并按「组件 + 实例 key」分配持久 hook 槽。
   */
  const renderComponent = (component, props) => {
    const instance = props?.sessionId ?? props?.target?.sessionId ?? "default";
    const key = (component.name || "anon") + "@" + instance;
    let byKey = hookSlots.get(component);
    if (!byKey) hookSlots.set(component, (byKey = new Map()));
    let slots = byKey.get(key);
    if (!slots) byKey.set(key, (slots = []));
    const previous = activeHooks;
    activeHooks = { slots, index: 0 };
    try { return component(props); } finally { activeHooks = previous; }
  };
  window.__renderComponent = renderComponent;
  const hookValue = (initial) => {
    if (!activeHooks) throw new Error("React hook rendered outside renderComponent");
    const frame = activeHooks;
    const index = frame.index++;
    if (!(index in frame.slots)) frame.slots[index] = typeof initial === "function" ? initial() : initial;
    return [frame.slots[index], (next) => {
      frame.slots[index] = typeof next === "function" ? next(frame.slots[index]) : next;
    }];
  };
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useState: hookValue,
    useCallback: (fn) => fn,
    useMemo: (fn) => fn(),
    useEffect: (fn) => fn(),
    useRef: (initial) => hookValue(() => ({ current: initial }))[0],
    useSyncExternalStore: (subscribe, getSnapshot) => {
      if (typeof subscribe !== "function") throw new TypeError("arg1 of useSyncExternalStore must be subscribe");
      if (typeof getSnapshot !== "function") throw new TypeError("arg2 of useSyncExternalStore must be getSnapshot");
      const disposer = subscribe(noop);
      if (typeof disposer !== "function") throw new TypeError("subscribe must return a disposer");
      return getSnapshot();
    },
    Fragment: "Fragment"
  };
  return function require(specifier) {
    if (specifier === "react") return react;
    if (specifier === "@deepseek-ai/dsh-client-ui-primitives") {
      return {
        Button: "Button",
        Modal: "Modal",
        Switch: "Switch",
        Menu: "Menu",
        IconSparkleRegular: "IconSparkleRegular",
        IconSettingsOutlineRegular: "IconSettingsOutlineRegular",
        IconChevronDownOutlineRegular: "IconChevronDownOutlineRegular",
        SettingsForm: "SettingsForm",
        SettingsValueField: "SettingsValueField",
        settingsTextField: (field) => ({
          field,
          format: (value) => (typeof value === "string" ? value : ""),
          parse: (text) => {
            const trimmed = text.trim();
            return trimmed === "" ? { kind: "clear" } : { kind: "set", value: trimmed };
          }
        }),
        settingsNumberField: (field) => ({
          field,
          format: (value) => (typeof value === "number" ? String(value) : ""),
          parse: (text) => {
            const trimmed = text.trim();
            if (trimmed === "") return { kind: "clear" };
            const parsed = Number(trimmed);
            return Number.isFinite(parsed) ? { kind: "set", value: parsed } : undefined;
          }
        }),
        SettingsFormModel: FakeSettingsFormModel
      };
    }
    throw new Error("unexpected require: " + specifier);
  };
}

function makeSlots(behaviour = {}) {
  const registered = [];
  const watchers = [];
  return {
    registered,
    watchers,
    of(name) {
      return registered.filter((entry) => entry.options.name === name);
    },
    inject(key, callback) {
      assert.equal(typeof callback, "function", "slots.inject needs a callback");
      return callback();
    },
    register(options, component) {
      if (behaviour.throwOnRegister) throw new Error("slot not declared");
      registered.push({ options, component });
      return () => {
        const index = registered.findIndex((entry) => entry.options === options);
        if (index >= 0) registered.splice(index, 1);
      };
    },
    onEntryError(fn) {
      watchers.push(fn);
      return () => watchers.pop();
    }
  };
}

/** configForms 替身：get(ns) 给出 SettingsFormModel 需要的 scope。 */
function makeConfigForms(behaviour = {}) {
  const listeners = new Set();
  const scope = {
    getSnapshot: () => ({
      status: behaviour.status ?? "ready",
      value: behaviour.value ?? {},
      base: {},
      revision: 1,
      writable: behaviour.writable ?? true
    }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    mutate: async () => true
  };
  const auxiliaryWrites = [];
  const auxiliaryForm = {
    getSnapshot: () => ({ value: behaviour.auxiliaryValue ?? { model: "auxiliary" } }),
    subscribe: () => () => {},
    set: async (field, value) => { auxiliaryWrites.push({ field, value }); return true; },
    unset: async (field) => { auxiliaryWrites.push({ field, value: undefined }); return true; }
  };
  return {
    scope,
    auxiliaryWrites,
    get: (ns) => {
      if (ns === "auxiliary-model-session-title") return behaviour.missingAuxiliary ? undefined : auxiliaryForm;
      assert.equal(ns, "dsh-auto-rename", "the form is bound to this plugin's namespace");
      if (behaviour.missingScope) return undefined;
      return scope;
    },
    whileServed(namespaces, register) {
      if (namespaces[0] === "auxiliary-model-session-title") return register(new Set(namespaces));
      assert.deepEqual(namespaces, ["dsh-auto-rename"], "the card follows this plugin's own namespace");
      if (behaviour.notServed) return () => {};
      return register(new Set(namespaces));
    }
  };
}

function makeSessions(behaviour = {}) {
  const renames = [];
  const byId = { ...(behaviour.byId ?? {}) };
  const listeners = new Set();
  return {
    renames,
    list: {
      getSnapshot: () => {
        if (behaviour.snapshotThrows) throw new TypeError("getSnapshot of undefined");
        return { byId };
      },
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      }
    },
/** 模拟左栏改名：更新列表标题并通知订阅者。 */
    setTitle: (id, title) => {
      byId[id] = { ...(byId[id] ?? {}), displayTitle: title };
      for (const listener of [...listeners]) listener();
    },
    using: async (id, options, operation) =>
      operation({
        binding: {
          session: {
            rename: async (title) => {
              renames.push({ id, source: options.source, title });
              return behaviour.renameFails
                ? { ok: false, error: { message: "session is archived" } }
                : { ok: true, value: { title, seq: 1 } };
            }
          }
        }
      })
  };
}

const { exports, render: renderComponent, window: fakeWindow, styleTags } = loadClient();

/** 记录 client 半边发起的请求，并按 NDJSON 逐行回放 /suggest、用 configValue 应答 /config。 */
function captureFetch(events, options = {}) {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    if (options.failNext === true) {
      options.failNext = false;
      return {
        ok: false,
        status: 500,
        json: async () => ({ ok: false, error: "probe exploded" })
      };
    }
    if (String(url).endsWith("/config") || String(url).endsWith("/settings")) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, value: options.configValue ?? {} })
      };
    }
    const lines = events.map((event) => JSON.stringify(event) + "\n");
    const chunks = options.split
      ? lines.flatMap((line) => [line.slice(0, 8), line.slice(8)])
      : lines;
    let index = 0;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          read: async () => (index < chunks.length
            ? { done: false, value: new TextEncoder().encode(chunks[index++]) }
            : { done: true })
        })
      }
    };
  };
  return { calls, restore: () => { globalThis.fetch = original; } };
}

/** 渲染一次入口，取出那颗按钮。 */
function renderButton(component, props) {
  const tree = renderComponent(component, props);
  const button = tree.children[0];
  assert.equal(button.type, "button", "first child must be a native button");
  return button;
}

/** 渲染一个 createElement 出来的节点（子组件也要走 hook 夹具，否则 useState 会抛）。 */
function renderNode(node) {
  return renderComponent(node.type, node.props);
}

/** 摊平 createElement 的 children（rest 参数会嵌套数组）。 */
function flattenChildren(node) {
  return node.children.flat(Infinity).filter(Boolean);
}

/** 建议栏里的候选按钮（有 title 的那些；「重新生成」没有 title）。 */
function candidatesOf(node) {
  return flattenChildren(node).filter((child) => child.type === "Button" && child.props.title !== undefined);
}

/**
 * 把注册项渲染一次：模拟渲染器做的两件事 —— 调 inject 拿 face，
 * 再把 face.hooks 里的 store 绑成 use<Name> 选择器 hook。
 */
function renderEntry(entry, extraProps = {}) {
  const face = entry.options.inject ? entry.options.inject() : {};
  const props = { t: (key) => key, ...extraProps };
  for (const [name, store] of Object.entries(face.hooks ?? {})) {
    const hookName = "use" + name[0].toUpperCase() + name.slice(1);
    props[hookName] = (selector) => selector(store.getSnapshot());
  }
  const { hooks, ...actions } = face;
  Object.assign(props, actions);
  return { props, tree: renderComponent(entry.component, props) };
}

/**
 * 假 ctx。
 *
 * exports.inject 只声明硬性服务（slots/locale/sessions）；configForms 与 remote 都走
 * ctx.get 可选查找。
 */
function makeCtx(slots, sessions, configForms, remoteSession, remoteModels, remote) {
  const services = new Map([["configForms", configForms]]);
  if (remoteSession !== undefined) services.set("remote.session", remoteSession);
  if (remoteModels !== undefined) services.set("remote:models", remoteModels);
  if (remote !== undefined) services.set("remote", remote);
  const get = (name) => services.get(name);
  const base = {
    slots,
    sessions,
    get,
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect: (fn) => fn(),
    logger: { warn: () => {} }
  };
  Object.defineProperty(base, "inject", {
    get() {
      throw new Error('dynamic ctx does not expose "inject"');
    }
  });
  return base;
}

const HEADER = "conversation.session.header.actions";
const CARD = "plugins.bundle.config";

/** 等异步链跑完。 */
async function flush() {
  for (let round = 0; round < 5; round++) await new Promise((resolve) => setImmediate(resolve));
}

// ---- 1. 模块元数据 ----
assert.equal(typeof exports.apply, "function", "client must export apply");
assert.deepEqual(exports.inject, ["slots", "locale", "sessions"], "client inject list");

// ---- 2. 顶部入口：注册形状 + 真的渲染一次 ----
{
  const slots = makeSlots();
  const ctx = makeCtx(slots, makeSessions({ byId: { s1: { displayTitle: "已有标题" } } }), makeConfigForms());
  await exports.apply(ctx);

  const header = slots.of(HEADER);
  assert.equal(header.length, 1, "exactly one header entry registered");
  const { options, component } = header[0];
  assert.equal(options.id, "dsh-auto-rename", "fresh id, never reuse a shipped cell");
  assert.equal(options.order, 20);
  assert.equal(options.locale, "dsh-auto-rename");
  assert.equal(options.inject, undefined, "no inject: standard props are enough, less that can throw");
  assert.equal(typeof component, "function");

  const button = renderButton(component, { sessionId: "s1" });
  assert.equal(button.props.disabled, false, "with a session the entry is enabled");
  assert.equal(button.props.type, "button");
  assert.equal(button.props.style.color, "var(--dsw-alias-label-tertiary)");
  assert.equal(button.props.style.background, "transparent");
  assert.equal(button.props.style.border, "0");
  assert.equal(button.props["aria-label"], undefined, "visible text is its accessible name");
  assert.equal(button.props.title, "action.aria", "title carries the tooltip");
  assert.equal(button.children[0].type, "IconSparkleRegular", "icon + text, like the native labels");
  assert.equal(button.children[0].props.size, 14, "native neighbours use size 14");
  assert.deepEqual(button.children.slice(1), ["action.label"], "label text comes from the locale table");
  const element = { style: {}, hovered: false, focused: false, matches(selector) {
    return selector === ":hover" ? this.hovered : selector === ":focus-visible" && this.focused;
  } };
  button.props.onMouseEnter({ currentTarget: element });
  assert.equal(element.style.color, "var(--dsw-alias-label-primary)", "hover emphasizes the label without a fill");
  element.hovered = false;
  button.props.onMouseLeave({ currentTarget: element });
  assert.equal(element.style.color, "var(--dsw-alias-label-tertiary)", "pointer leave restores the native default");
  element.focused = true;
  button.props.onFocus({ currentTarget: element });
  assert.equal(element.style.color, "var(--dsw-alias-label-primary)", "keyboard focus emphasizes the label");
  element.focused = false;
  button.props.onBlur({ currentTarget: element });
  assert.equal(element.style.color, "var(--dsw-alias-label-tertiary)", "blur restores the native default");

  const http = captureFetch([
    { type: "title", title: "建议一" },
    { type: "title", title: "建议二" },
    { type: "done" }
  ]);
  try {
    await button.props.onClick();
    assert.deepEqual(
      http.calls.map((call) => call.url),
      ["/dsh-auto-rename/suggest", "/dsh-auto-rename/config"],
      "opening the dialog pulls suggestions and the current config once"
    );
    assert.deepEqual(http.calls[0].body, { sessionId: "s1" }, "the suggestion call carries the session id");
  } finally {
    http.restore();
  }
  const dialog = renderComponent(component, { sessionId: "s1" }).children[1];
  const modal = renderNode(dialog);
  const stripElement = flattenChildren(modal).find((child) => child.props?.store !== undefined && child.props?.onPick !== undefined);
  assert.ok(stripElement, "the suggestion strip is rendered");
  stripElement.props.store.set({ status: "ready", titles: [] });
  const strip = renderNode(stripElement);
  const regenerate = strip.children.at(-1);
  assert.equal(regenerate.props.style.color, "var(--dsw-alias-label-tertiary)", "regenerate matches the gray suggestion heading");

  stripElement.props.store.set({ status: "loading", titles: ["建议一"] });
  const partial = renderNode(stripElement);
  const partialTitles = candidatesOf(partial);
  assert.deepEqual(partialTitles.map((node) => node.props.title), ["建议一"], "an arrived candidate renders while the rest are still loading");
  assert.equal(
    flattenChildren(partial).filter((child) => child.type === "Button" && child.props.title === undefined).length,
    0,
    "regenerate stays hidden until the stream finishes"
  );

  const animated = [];
  const elementWithAnimate = { animate: (frames, options) => { animated.push({ frames, options }); } };
  partialTitles[0].props.ref(elementWithAnimate);
  assert.equal(animated.length, 1, "a freshly mounted candidate plays the reveal");
  assert.deepEqual(animated[0].frames, [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }], "the mask sweeps left to right");
  assert.equal(animated[0].options.duration, 500, "about half a second");

  fakeWindow.prefersReducedMotion = true;
  try {
    const still = [];
    partialTitles[0].props.ref({ animate: (frames) => still.push(frames) });
    assert.equal(still.length, 0, "reduced-motion skips the reveal");
  } finally {
    fakeWindow.prefersReducedMotion = false;
  }

  stripElement.props.store.set({ status: "error", titles: ["建议一", "建议二"] });
  const degraded = renderNode(stripElement);
  assert.deepEqual(
    candidatesOf(degraded).map((node) => node.props.title),
    ["建议一", "建议二"],
    "a partial failure keeps the candidates that did arrive"
  );

  const idle = renderButton(component, { sessionId: undefined });
  assert.equal(idle.props.disabled, true, "without a session the entry is disabled");
  const quiet = captureFetch([]);
  try {
    await idle.props.onClick();
    assert.equal(quiet.calls.length, 0, "a disabled entry must not call the bridge");
  } finally {
    quiet.restore();
  }
}

// ---- 2b. 服务端拒绝改名 → 抛错，不能静默当成成功 ----
{
  const sessions = makeSessions({ renameFails: true });
  await assert.rejects(
    () =>
      sessions.using("s1", { source: "workspaceOperation" }, (ref) =>
        ref.binding.session.rename("x").then((result) => {
          if (!result.ok) throw new Error(result.error.message);
        })
      ),
    /session is archived/
  );
}

// ---- 2c. 行边界与 chunk 边界不对齐时，半行必须被拼回 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  const component = slots.of(HEADER)[0].component;

  const http = captureFetch([
    { type: "title", title: "拆开的建议" },
    { type: "done" }
  ], { split: true });
  let settled;
  try {
    const button = renderButton(component, { sessionId: "s1" });
    settled = button.props.onClick();
  } finally {
  }
  await settled;
  await flush();
  http.restore();

  const dialog = renderComponent(component, { sessionId: "s1" }).children[1];
  const stripElement = flattenChildren(renderNode(dialog)).find((child) => child.props?.store !== undefined && child.props?.onPick !== undefined);
  const titles = candidatesOf(renderNode(stripElement)).map((node) => node.props.title);
  assert.deepEqual(titles, ["拆开的建议"], "a line split across chunks is reassembled, not dropped");
}

// ---- 2d. 弹窗限高 + 设置图标 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  const component = slots.of(HEADER)[0].component;

  assert.equal(styleTags.length, 1, "the dialog stylesheet is injected exactly once");
  const css = styleTags[0].textContent;
  assert.match(css, /\.dsh-auto-rename-dialog\{max-height:100%\}/, "the dialog caps its height");
  assert.match(
    css,
    /\.dsh-auto-rename-dialog-content>:last-child\{overflow-y:auto;min-height:0\}/,
    "the scroll region is the body, so the header keeps its width"
  );
  assert.doesNotMatch(
    css,
    /\.dsh-auto-rename-dialog-content\{[^}]*overflow-y:auto/,
    "the scroll must not sit on .content"
  );
  assert.match(css, /\.dsh-auto-rename-settings\{position:absolute;top:22px;right:50px/, "the gear sits left of the close button");

  const http = captureFetch([]);
  try {
    await renderButton(component, { sessionId: "s1" }).props.onClick();
  } finally {
    http.restore();
  }
  const modal = renderNode(renderComponent(component, { sessionId: "s1" }).children[1]);
  assert.equal(modal.type, "Modal", "the dialog is still the host Modal");
  assert.equal(modal.props.className, "dsh-auto-rename-dialog", "the height cap reaches the Modal");
  assert.equal(modal.props.contentClassName, "dsh-auto-rename-dialog-content", "so does the scroll region");
  const gear = flattenChildren(modal).find((child) => child.type === "button" && child.props.className === "dsh-auto-rename-settings");
  assert.ok(gear, "the settings gear is rendered");
  assert.equal(gear.type, "button", "the gear is a native button (keyboard + AT semantics)");
  assert.equal(gear.props.className, "dsh-auto-rename-settings");
  assert.equal(gear.props["aria-expanded"], false, "collapsed until asked");
  assert.equal(gear.children[0].type, "IconSettingsOutlineRegular", "a settings glyph, size 14 like the close button");
  assert.equal(gear.children[0].props.size, 14);
  gear.props.onClick();
  assert.equal(gear.props["aria-label"], "settings.show", "the collapsed gear names the action");
}

// ---- 3. 设置页：注册到 bundle 自己的配置槽 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));

  const cards = slots.of(CARD);
  assert.equal(cards.length, 1, "the settings page registers into the bundle's own config slot");
  assert.equal(cards[0].options.key, "dsh-auto-rename", "the key is the bundle package name");
  assert.equal(cards[0].options.locale, "dsh-auto-rename");
  assert.equal(typeof cards[0].options.inject, "function", "the face is built lazily per registration");
  assert.equal(slots.of("plugins.item").length, 0, "the plugin stays out of the official 'built-in plugins' area");
  assert.equal(slots.of(HEADER).length, 1, "the header entry still registers alongside it");
}

// ---- 3a. 宿主没服务这个命名空间时整块不出现 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms({ notServed: true })));
  assert.equal(slots.of(CARD).length, 0, "an unserved namespace leaves no trace of the config card");
  assert.equal(slots.of(HEADER).length, 1, "and the header entry is unaffected");
}

// ---- 3b. configForms 缺席 / Config schema 未注册：卡片静默缺席 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), undefined));
  assert.equal(slots.of(CARD).length, 0, "without configForms the settings card is simply absent");
  assert.equal(slots.of(HEADER).length, 1, "and the header entry is unaffected");
}
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms({ missingScope: true })));
  assert.equal(slots.of(CARD).length, 0, "an unregistered Config schema leaves the card absent");
  assert.equal(slots.of(HEADER).length, 1, "and the header entry still registers");
}

// ---- 3c. 注册成功 ≠ 渲染成功：SettingsCard 必须真能渲染出来 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  const card = slots.of(CARD)[0];
  assert.ok(card, "precondition: the card is registered");
  const { tree } = renderEntry(card, { view: "settings" });
  assert.ok(tree, "the settings card renders without throwing");
  assert.equal(tree.type, "section", "the settings area is one collapsible card");

  const [head, body] = tree.children;
  assert.equal(head.type, "button", "the card header is a real button");
  assert.equal(head.props["aria-expanded"], false, "collapsed by default");
  assert.equal(body, null, "the form is not mounted while collapsed");
  assert.equal(head.props["aria-controls"], "dsh-auto-rename-settings-card-body", "aria-controls points at the body id");
  const title = head.children.find((child) => child.type === "span" && child.props.style?.fontWeight === 500);
  assert.equal(title.children[0], "settings.title", "the header shows the settings title");

  head.props.onClick();
  const opened = renderEntry(card, { view: "settings" }).tree.children[1];
  assert.ok(opened, "the body mounts after one click");
  assert.equal(opened.props.id, head.props["aria-controls"], "aria-controls points at the body");
  const form = opened.children.find((child) => child.type === "SettingsForm");
  assert.ok(form, "the body wraps the host SettingsForm");
  head.props.onClick();
  assert.equal(renderEntry(card, { view: "settings" }).tree.children[1], null, "collapses again on the second click");

  const summary = renderEntry(card, { view: "summary" });
  assert.equal(typeof summary.tree, "string", "the summary row is plain text");
}

// ---- 3d. 卡片里的字段：包含自管模型与推理 ----
{
  const openBody = (card) => {
    const first = renderEntry(card, { view: "settings" }).tree.children;
    if (first[1] !== null) return first[1];
    first[0].props.onClick();
    return renderEntry(card, { view: "settings" }).tree.children[1];
  };
  const slots = makeSlots();
  const catalog = {
    groups: [{ id: "acme", name: "ACME", models: [{ id: "m1", name: "Model 1" }] }]
  };
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms(), undefined, undefined, {
    models: { catalog: async () => ({ ok: true, value: catalog }) }
  }));
  await flush();
  exports.__test.reasoningStore.set({
    known: true, efforts: ["low"], requested: "auto", effort: "low", off: false, maxOutputTokens: 4096
  });
  const card = slots.of(CARD)[0];
  const body = openBody(card);
  const form = body.children.find((child) => child.type === "SettingsForm");
  const rows = form.props.children;
  const keys = rows.map((row) => row?.props?.key);
  assert.ok(keys.includes("allowUnlock"), "the card edits the unlock switch");
  assert.ok(keys.includes("suggestionCount"), "the card edits the suggestion count");
  assert.ok(keys.includes("maxInputBytes"), "the card edits the input byte limit");
  assert.ok(keys.includes("timeoutMs"), "the card edits the timeout");
  assert.ok(keys.includes("modelSelect"), "the card renders the naming model picker");
  assert.ok(keys.includes("reasoningEffort"), "the card renders the reasoning effort row");
  assert.ok(keys.includes("targetCjkCharacters"), "the card edits title width");
  assert.ok(keys.includes("autoRenameEnabled"), "the card edits auto-refresh cadence");
}

// ---- 3e. 弹窗内自绘的设置面板 ----
{
  const SettingsPanel = exports.__test.SettingsPanel;
  assert.equal(typeof SettingsPanel, "function", "the panel is exported for direct rendering");
  const forms = makeConfigForms();
  const catalog = {
    groups: [{ id: "acme", name: "ACME", models: [
      { id: "m1", name: "Model 1", reasoning: { efforts: [{ id: "low", name: "Low" }] } }
    ] }]
  };
  await exports.apply(makeCtx(makeSlots(), makeSessions(), forms, undefined, undefined, {
    models: { catalog: async () => ({ ok: true, value: catalog }) }
  }));
  await flush();
  exports.__test.reasoningStore.set({
    known: true, efforts: ["low", "high"], requested: "auto", effort: "low", off: false, maxOutputTokens: 4096
  });
  await flush();
  const flat = (node) => node.children.flat(Infinity).filter(Boolean);
  const store = (snapshot) => ({ getSnapshot: () => snapshot, subscribe: () => () => {} });
  const base = {
    status: "idle",
    draft: {
      allowUnlock: true,
      provider: "",
      model: "",
      modelSource: "primary",
      reasoningEffort: "auto",
      suggestionCount: 3,
      maxInputBytes: 4096,
      timeoutMs: 60000
    },
    message: ""
  };
  const edited = [];
  const deep = (node, out = []) => {
    for (const child of flat(node)) {
      if (typeof child.type === "function" && child.type !== "Fragment") {
        const rendered = renderNode(child);
        out.push(rendered);
        if (Array.isArray(rendered.children)) deep(rendered, out);
        continue;
      }
      out.push(child);
      if (Array.isArray(child.children)) deep(child, out);
    }
    return out;
  };
  const panel = (snapshot = base, draft) =>
    renderNode({
      type: SettingsPanel,
      props: {
        sessionId: "3e",
        store: store(draft ? { ...snapshot, draft } : snapshot),
        onEdit: (field, value) => edited.push([field, value]),
        onSave: () => {}
      }
    });
  const nodes = (snapshot, draft) => [panel(snapshot, draft), ...deep(panel(snapshot, draft))];

  const inputs = nodes().filter((n) => n.type === "input");
  const values = inputs.map((n) => n.props.value);
  assert.ok(values.includes("3"), "suggestion count comes from the live config");
  assert.ok(values.includes("4096"), "input limit comes from the live config");
  assert.ok(values.includes("60000"), "timeout comes from the live config");
  assert.ok(
    nodes().some((n) => n.type === "Switch" && n.props.checked === true),
    "the boolean row reflects the live config"
  );

  const countInput = inputs.find((n) => n.props["aria-label"] === "settings.count");
  countInput.props.onChange({ target: { value: "5" } });
  assert.deepEqual(edited, [["suggestionCount", "5"]], "editing reports the field and raw text upward");

  const http = captureFetch([], { configValue: { suggestionCount: 5 } });
  try {
    await exports.__test.saveConfig({ suggestionCount: 5 });
    const writes = http.calls.filter((c) => c.url.endsWith("/settings"));
    assert.equal(writes.length, 1, "saving writes exactly once");
    assert.deepEqual(writes[0].body, { suggestionCount: 5 }, "the staged draft is what gets written");
  } finally {
    http.restore();
  }

  const saving = nodes({ ...base, status: "saving" })
    .find((n) => n.type === "Button" && n.children.includes("saving"));
  assert.ok(saving, "a saving panel shows its busy label");
  assert.equal(saving.props.disabled, true, "the save button is disabled while saving");
  const idle = nodes({ ...base, status: "idle" }).find((n) => n.type === "Button" && n.children.includes("save"));
  assert.equal(idle.props.disabled, false, "only the saving state disables the button");

  const headerStore = exports.__test.headerStatusStore;
  headerStore.set({ state: "registered", message: "" });
  assert.ok(
    nodes().some((n) => typeof n.children?.[0] === "string" && n.children[0] === "settings.headerOk"),
    "the header status line is still surfaced in the panel"
  );
  headerStore.set({ state: "pending", message: "" });

  const root = panel();
  assert.equal(root.props.style.borderRadius, "var(--dsw-radius-lg)", "the settings block is a rounded box");
  assert.match(root.props.style.border, /solid/, "the box has a visible border in both themes");
  assert.ok(root.props.style.marginTop, "it is separated from the suggestion strip above it");

  const selects = nodes().filter((n) => n.type === "select");
  assert.equal(selects.length, 1, "the reasoning effort selector is rendered");
  assert.equal(exports.__test.modelCatalog.store.getSnapshot().status, "ready", "the model catalog loads from the remote service");
  const menu = nodes().find((n) => n.type === "Menu");
  assert.ok(menu, "the model picker opens a menu");
  assert.equal(menu.props.selectedId, "follow", "the naming model defaults to following the main model");
  const itemIds = menu.props.items.map((item) => item.id);
  assert.ok(itemIds.includes("follow"), "the menu offers following the main model");
  assert.ok(itemIds.includes("auxiliary"), "the menu offers following the auxiliary model");
  assert.ok(itemIds.includes(JSON.stringify(["acme", "m1"])), "the full model catalog is offered");
  menu.props.onSelect(JSON.stringify(["acme", "m1"]));
  assert.deepEqual(edited.slice(-3), [["provider", "acme"], ["model", "m1"], ["modelSource", "custom"]]);
  menu.props.onSelect("follow");
  assert.deepEqual(edited.slice(-3), [["provider", ""], ["model", ""], ["modelSource", "primary"]]);
  menu.props.onSelect("auxiliary");
  assert.deepEqual(edited.slice(-3), [["provider", ""], ["model", ""], ["modelSource", "auxiliary"]]);
  assert.equal(menu.props.anchor.type, "button", "the menu is anchored to the picker trigger");
  assert.equal(menu.props.anchor.props["aria-label"], "settings.pickModel", "the picker trigger is labelled");
  assert.equal(selects[0].props.value, "auto", "reasoning effort defaults to auto");
  assert.ok(flattenChildren(selects[0]).some((n) => n.type === "option" && String(n.children?.[0]) === "low"), "declared efforts are offered");
  selects[0].props.onChange({ target: { value: "low" } });
  assert.deepEqual(edited.at(-1), ["reasoningEffort", "low"]);

  const numbers = nodes().filter((n) => n.type === "input" && n.props.style?.textAlign === "center");
  assert.equal(numbers.length, 6, "numeric fields share one compact control");
  assert.deepEqual(
    numbers.map((n) => n.props.style.width),
    ["76px", "76px", "76px", "76px", "76px", "76px"],
    "every numeric control is the same width, so the right column lines up"
  );
  for (const control of numbers) {
    assert.equal(control.props.inputMode, "numeric", "numeric fields ask for the numeric keypad");
  }
  assert.ok(
    inputs.some((n) => n.props["aria-label"] === "settings.provider" && n.props.value === ""),
    "the picker always shows the provider box"
  );
  assert.ok(
    inputs.some((n) => n.props["aria-label"] === "settings.modelName" && n.props.value === ""),
    "the picker always shows the model box"
  );
  const customNodes = nodes(base, { ...base.draft, provider: "acme", model: "m1", modelSource: "custom" });
  const customInputs = customNodes.filter((n) => n.type === "input");
  assert.ok(
    customInputs.some((n) => n.props["aria-label"] === "settings.provider" && n.props.value === "acme"),
    "a custom route shows the provider"
  );
  assert.ok(
    customInputs.some((n) => n.props["aria-label"] === "settings.modelName" && n.props.value === "m1"),
    "a custom route shows the model"
  );

  // 数字行的 hint 必须带上 schema 范围
  const dictionaries = exports.__test.dictionaries;
  for (const [key, range] of [
    ["settings.countHint", /1[–-]5/],
    ["settings.inputBytesHint", /256[–-]1048576/],
    ["settings.timeoutHint", /1000[–-]600000/]
  ]) {
    assert.match(dictionaries.zh[key], range, `zh ${key} states its accepted range`);
    assert.match(dictionaries.en[key], range, `en ${key} states its accepted range`);
  }
}

// ---- 3f. 设置读写只涉及增强字段；加载与保存不探测模型 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  renderButton(slots.of(HEADER)[0].component, { sessionId: "s1" });
  const HeaderAction = exports.__test.HeaderAction;
  const editSetting = HeaderAction.__testEditSetting;
  const saveSettings = HeaderAction.__testSaveSettings;
  const loadSettings = HeaderAction.__testLoadSettings;

  const http = captureFetch([], {
    configValue: { allowUnlock: false, suggestionCount: 4, maxInputBytes: 2048, timeoutMs: 30000 }
  });
  try {
    await loadSettings();
    await new Promise((resolve) => setImmediate(resolve));
    editSetting("suggestionCount", "5");
    await saveSettings();
    const saved = http.calls.filter((c) => c.url.endsWith("/settings"));
    assert.equal(saved.length, 1, "saving writes the draft once");
    assert.deepEqual(saved[0].body, {
      autoRenameEnabled: true,
      allowUnlock: false,
      provider: "",
      model: "",
      modelSource: "primary",
      reasoningEffort: "auto",
      suggestionCount: 5,
      maxInputBytes: 2048,
      timeoutMs: 30000
    });
    assert.equal(http.calls.filter((c) => c.url.endsWith("/config")).length, 1, "editing a field does not re-probe");
    assert.equal(exports.__test.configCache.getSnapshot().allowUnlock, false, "saving updates the config cache for live hints");
  } finally {
    http.restore();
  }
}

// ---- 3f2. 模型选择：一次写入来源并探测 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  renderButton(slots.of(HEADER)[0].component, { sessionId: "s-model" });
  const HeaderAction = exports.__test.HeaderAction;
  const editModel = HeaderAction.__testEditModel;
  const saveSettings = HeaderAction.__testSaveSettings;
  const http = captureFetch([], { configValue: {} });
  try {
    await editModel("acme", "m1", "custom");
    const probes = http.calls.filter((call) => call.url.endsWith("/config"));
    assert.equal(probes.length, 1, "choosing a model probes the new model once");
    assert.deepEqual(probes[0].body, {
      provider: "acme",
      model: "m1",
      modelSource: "custom",
      reasoningEffort: "auto"
    });
    await saveSettings();
    const saved = http.calls.filter((call) => call.url.endsWith("/settings"));
    assert.equal(saved.length, 1, "saving writes the chosen model once");
    assert.deepEqual(saved[0].body, {
      provider: "acme",
      model: "m1",
      modelSource: "custom",
      reasoningEffort: "auto"
    });
  } finally {
    http.restore();
  }
}

// ---- 3g. 当前命名策略提示：按本插件的自动刷新开关 ----
{
  const { titlePolicyHint, dictionaries } = exports.__test;
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  assert.equal(titlePolicyHint(false), "policy.firstPrompt");
  assert.equal(titlePolicyHint(true), "policy.allPrompts");
  assert.equal(titlePolicyHint(undefined), null, "no setting means no hint");

  const zh = dictionaries.zh;
  assert.ok(zh["policy.firstPrompt"].includes("随对话更新标题"));
  assert.ok(zh["policy.allPrompts"].includes("随对话更新标题"));
  for (const key of ["policy.firstPrompt", "policy.allPrompts"]) {
    assert.ok(!/session-title|first-prompt|all-prompts|\.llm/i.test(zh[key]), `${key} must not expose internal provider ids`);
    assert.ok(!/session-title|first-prompt|all-prompts|\.llm/i.test(dictionaries.en[key]), `en ${key} must not expose internal provider ids`);
  }

  // 弹窗渲染出提示行：由 /config 的自动刷新开关驱动
  const policySlots = makeSlots();
  await exports.apply(makeCtx(policySlots, makeSessions(), makeConfigForms()));
  const component = policySlots.of(HEADER)[0].component;
  const hintOf = async (autoRenameEnabled) => {
    const http = captureFetch([], { configValue: { autoRenameEnabled } });
    try {
      await renderButton(component, { sessionId: "s1" }).props.onClick();
      await flush();
    } finally {
      http.restore();
    }
    const modal = renderNode(renderComponent(component, { sessionId: "s1" }).children[1]);
    return flattenChildren(modal).find((node) => node?.type === "p" && /^policy\./.test(String(node.children?.[0])))?.children?.[0];
  };

  assert.equal(await hintOf(false), "policy.firstPrompt", "the dialog shows the first-prompt policy hint");
  assert.equal(await hintOf(true), "policy.allPrompts", "the dialog shows the all-prompts policy hint");
  assert.equal(await hintOf(undefined), undefined, "no policy hint without a configured cadence");
}

// ---- 4. 会话不在列表里 → 标题降级为空，入口照常渲染 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions({ byId: {} }), makeConfigForms()));
  const http = captureFetch([]);
  try {
    renderButton(slots.of(HEADER)[0].component, { sessionId: "unknown" }).props.onClick();
  } finally {
    http.restore();
  }
}

// ---- 5. getSnapshot 抛错 → 点击不许抛穿 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions({ snapshotThrows: true }), makeConfigForms()));
  const http = captureFetch([]);
  try {
    await renderButton(slots.of(HEADER)[0].component, { sessionId: "s1" }).props.onClick();
    assert.equal(
      http.calls.filter((call) => call.url.endsWith("/suggest")).length,
      1,
      "still fetches suggestions even when the session snapshot throws"
    );
  } finally {
    http.restore();
  }
}

// ---- 6. sessions 服务整个缺失 → 入口仍然渲染，点击不抛 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, undefined, makeConfigForms()));
  renderButton(slots.of(HEADER)[0].component, { sessionId: "s1" });
}

// ---- 7. 注册抛错（槽位未声明）→ apply 不炸 ----
{
  const slots = makeSlots({ throwOnRegister: true });
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  assert.equal(slots.registered.length, 0, "nothing registered");
}

// ---- 8. 没有 slots 服务时 apply 也必须活着 ----
{
  await exports.apply({
    sessions: makeSessions(),
    configForms: makeConfigForms(),
    locale: { register: () => () => {}, bind: () => (key) => key },
    effect: (fn) => fn()
  });
}

// ---- 9. 标题来源读取：last-wins ----
{
  const { readSourceKind } = exports.__test;
  const records = [
    { event: { type: "user/message", seq: 1, data: { source: { kind: "user" } } } },
    { event: { type: "session/title", seq: 2, data: { source: { kind: "user" } } } },
    { event: { type: "session/title", seq: 3, data: { source: { kind: "provider", provider: "acme" } } } }
  ];
  const remote = { events: async () => ({ records, hasMore: false }) };
  const ctx = { get: (name) => (name === "remote.session" ? remote : undefined) };
  assert.equal(await readSourceKind(ctx, "s1"), "provider", "last title event wins, user/message is ignored");

  const userOnly = { events: async () => ({ records: records.slice(0, 2), hasMore: false }) };
  assert.equal(await readSourceKind({ get: () => userOnly }, "s1"), "user", "a user-sourced title means locked");

  const enveloped = { events: async () => ({ ok: true, value: { records: records.slice(0, 2), hasMore: false } }) };
  assert.equal(await readSourceKind({ get: () => enveloped }, "s1"), "user", "remote result envelope is unwrapped");

  const missing = { get: () => undefined };
  assert.equal(await readSourceKind(missing, "s1"), null, "no remote.session degrades to unlocked");

  const throwing = { events: async () => { throw new Error("offline"); } };
  assert.equal(await readSourceKind({ get: () => throwing }, "s1"), null, "a failed read degrades to unlocked");
}

// 翻页：第一页没有标题事件时向前翻，直到找到
{
  const { readSourceKind } = exports.__test;
  const pages = [
    { records: [{ event: { type: "user/message", seq: 10, data: {} } }], hasMore: true },
    { records: [{ event: { type: "session/title", seq: 4, data: { source: { kind: "user" } } } }], hasMore: false }
  ];
  let call = 0;
  const remote = { events: async () => pages[call++] };
  assert.equal(await readSourceKind({ get: () => remote }, "s1"), "user", "paging finds an earlier title event");
  assert.equal(call, 2, "two pages were read");
}

// ---- 10. 顶部锁图标：锁定时出现，禁止解锁时灰掉不可点，点击走 /refresh-title ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  const component = slots.of(HEADER)[0].component;
  const { lockStore } = exports.__test;

  lockStore.set({ sessionId: "s1", locked: false, allowUnlock: true });
  let tree = renderComponent(component, { sessionId: "s1" });
  assert.equal(flattenChildren(tree).find((c) => c.props?.className === "dsh-auto-rename-lock-header"), undefined, "no lock icon when unlocked");

  lockStore.set({ sessionId: "s1", locked: true, allowUnlock: false });
  tree = renderComponent(component, { sessionId: "s1" });
  const locked = flattenChildren(tree).find((c) => c.props?.className === "dsh-auto-rename-lock-header");
  assert.ok(locked, "a locked session shows a lock icon");
  assert.equal(locked.props.disabled, true, "disallowed unlock greys the icon out");
  assert.equal(locked.props["aria-label"], "lock.disabled", "the disabled icon explains why");

  lockStore.set({ sessionId: "s1", locked: true, allowUnlock: true });
  tree = renderComponent(component, { sessionId: "s1" });
  const enabled = flattenChildren(tree).find((c) => c.props?.className === "dsh-auto-rename-lock-header");
  assert.equal(enabled.props.disabled, false, "an allowed unlock is clickable");

  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return {
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        value: { title: "新的 AI 标题", source: { kind: "provider", provider: "session-title-all-prompts-llm" } }
      })
    };
  };
  try {
    await enabled.props.onClick();
    await flush();
    assert.equal(calls.length, 1, "one refresh-title request");
    assert.equal(calls[0].url, "/dsh-auto-rename/refresh-title", "unlock hits the refresh route");
    assert.deepEqual(calls[0].body, { sessionId: "s1" }, "the request carries the session id");
    assert.equal(lockStore.getSnapshot().locked, false, "local lock state clears after a successful unlock");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

// ---- 11. 左栏改名：列表标题变化触发来源重读，锁图标出现 ----
{
  let renamed = false;
  const remote = {
    events: async () => ({
      records: [{
        event: {
          type: "session/title",
          seq: 3,
          data: { source: renamed ? { kind: "user" } : { kind: "provider", provider: "session-title-all-prompts-llm" } }
        }
      }],
      hasMore: false
    })
  };
  const sessions = makeSessions({ byId: { s1: { displayTitle: "旧标题" } } });
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, sessions, makeConfigForms(), remote));
  const component = slots.of(HEADER)[0].component;
  const { lockStore } = exports.__test;
  lockStore.set({ sessionId: "s1", locked: false, allowUnlock: true });
  const http = captureFetch([]);
  try {
    renderComponent(component, { sessionId: "s1" });
    await flush();
    assert.equal(lockStore.getSnapshot().locked, false, "precondition: not locked yet");
    renamed = true;
  sessions.setTitle("s1", "左栏新标题");
    await flush();
    assert.equal(lockStore.getSnapshot().locked, true, "a sidebar rename marks the session as locked");
    const tree = renderComponent(component, { sessionId: "s1" });
    assert.ok(
      flattenChildren(tree).find((c) => c.props?.className === "dsh-auto-rename-lock-header"),
      "the lock icon appears after an external rename"
    );
  } finally {
    http.restore();
  }
}

console.log("client smoke ok: header entry, settings card/panel, policy hint, inject never throws, failures degrade, lock icon, title source");
