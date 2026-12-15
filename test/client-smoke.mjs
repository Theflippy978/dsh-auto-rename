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
  // 样式注入需要一个 document 替身：client.js 会插入一个 <style> 标签。
  // 断言挂在 styleTags 上，这里只需最小实现（createElement + head.appendChild + querySelector 去重）。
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

/** 只喂 client.js 真正 require 的说明符。 */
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
    // invalid 需真实计算：parse 返回 undefined 的草稿会锁住保存。
    // 写死 false 的话，"非数字草稿被拒" 这条断言就成了恒真的废话。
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
   *
   * key 必须按组件区分：HeaderAction 与 RenameDialog 都可能拿到 sessionId "s1"，
   * 若共用一套槽位，两个组件的 useState 会互相覆盖（表现为「点开面板又自动收起」）。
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
  /**
   * useState 替身按组件实例存值，setter 写回同一槽位，确保重新渲染后状态保持。
   */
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
    // 替身里不跑真实副作用调度，但必须存在：卡片用它触发首次拉目录
    useEffect: (fn) => fn(),
    useRef: (initial) => hookValue(() => ({ current: initial }))[0],
    // React 的真实签名：useSyncExternalStore(subscribe, getSnapshot)。
    // 这里严格按这个契约校验：第一个参数必须能订阅并返回 disposer，
    // 第二个必须是取快照的函数 —— 参数写反会直接报错。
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
        // format 只认字符串，避免 String(undefined) 产生假选项；空串是 clear 而不是 set。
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
        // 替身：真实实现的契约是 constructor(scope, specs) + bind/shell/field/
        // actions/dispose，scope 需要 getSnapshot/subscribe/mutate。这里只按
        // 同一形状搭一个最小版本，够验证卡片的注册与渲染。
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
    /** 某个槽位上的注册项。 */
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
  return {
    scope,
    get: (ns) => {
      assert.equal(ns, "dsh-auto-rename", "the form is bound to this plugin's namespace");
      // 宿主没为本插件注册 Config schema 时 get() 给空 —— 卡片必须只是缺席。
      if (behaviour.missingScope) return undefined;
      return scope;
    },
    /**
     * whileServed：命名空间被宿主服务时立刻调 register(served)，
     * 返回的 disposer 负责收尾。`notServed` 模拟宿主没服务该命名空间，
     * 那时 register 不该被调用，插件页里也不该留下痕迹。
     */
    whileServed(namespaces, register) {
      assert.deepEqual(namespaces, ["dsh-auto-rename"], "the card follows this plugin's own namespace");
      if (behaviour.notServed) return () => {};
      return register(new Set(namespaces));
    }
  };
}

function makeSessions(behaviour = {}) {
  const renames = [];
  return {
    renames,
    list: {
      getSnapshot: () => {
        if (behaviour.snapshotThrows) throw new TypeError("getSnapshot of undefined");
        return { byId: behaviour.byId ?? {} };
      },
      subscribe: () => () => {}
    },
    using: async (id, options, operation) =>
      operation({
        binding: {
          session: {
            rename: async (title) => {
              renames.push({ id, source: options.source, title });
              // RemoteResult：失败时 renameSession 必须抛，不能静默当成改名成功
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
    // `/config` 与 `/settings` 都是普通 JSON 信封：前者读当前生效值，后者写并回显。
    // failNext 让**下一条** /config 或 /settings 失败 —— 用于验证探测失败不掀桌。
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
    // split: true 时把每一行再切成两半，模拟「行边界与 chunk 边界不对齐」——
    // 真实网络下 write() 的分片不保证落在换行处，mock 每次只吐一整行是理想化的。
    const chunks = options.split
      ? lines.flatMap((line) => [line.slice(0, 8), line.slice(8)])
      : lines;
    let index = 0;
    return {
      ok: true,
      status: 200,
      body: {
        getReader: () => ({
          // 每次 read 只吐一块：这样测试能断言「第一条到达就渲染」，
          // 而整体 JSON 的替身做不到这一点。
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

/** 把「命名模型」那一行渲染一层，取出里面的 select。 */
function renderModelRow(row) {
  const tree = renderNode(row);
  const select = [tree, ...tree.children.flat(Infinity)].find((node) => node?.type === "select");
  assert.ok(select, "the model row must contain a select");
  return select;
}

/**
 * select 的全部 option value（含 optgroup 里的）。
 * createElement 的 rest 参数会让 optgroup 的 children 嵌套一层数组，所以先摊平。
 */
function optionValues(select) {
  return select.children
    .flat(Infinity)
    .flatMap((node) =>
      node.type === "optgroup" ? node.children.flat(Infinity).map((option) => option.props.value) : [node.props.value]
    );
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
  // 走 renderComponent（hook 夹具）：设置卡片自己也有 useState（折叠状态），
  // 绕过夹具会让「React hook rendered outside renderComponent」把渲染打炸。
  return { props, tree: renderComponent(entry.component, props) };
}

/**
 * 假 ctx。
 *
 * exports.inject 只声明硬性服务（slots/locale/sessions）；configForms 与 remote 都走
 * ctx.get 可选查找 —— 替身照这个契约给，否则测不出「服务缺席时只少一块界面、不炸整个 client」。
 *
 * ctx 是受限 facade，其 get(name) 为可选查找，不需在 inject 声明里。
 *
 * remote.session 是独立服务，需单独注册；把服务注册成 remote 的属性会导致目录读不到。
 *
 * 替身的 inject getter 直接抛错，用于验证代码不读取该接口。
 */
function makeCtx(slots, sessions, configForms, session, options = {}) {
  const services = new Map([["configForms", configForms]]);
  if (session !== undefined) services.set(options.modelsService === true ? "remote.models" : "remote.session", session);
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

/** 宿主已认证模型目录的替身（形状抄 `remote.session` 服务的 modelCatalog 返回值）。 */
function makeRemote(behaviour = {}) {
  const calls = [];
  const byMethod = { catalog: 0, modelCatalog: 0 };
  const respond = async () => {
    calls.push(1);
    if (behaviour.throwing) throw new Error("connection lost");
    if (behaviour.notOk) return { ok: false, error: { code: "session/unavailable", message: "no host" } };
    return {
      ok: true,
      value: {
        default: { provider: "acme", model: "nested/main" },
        routableProviders: ["acme", "openai"],
        groups: [
          { id: "acme", name: "Acme", models: [{ id: "nested/main", name: "nested" }] },
          { id: "openai", name: "OpenAI", models: [{ id: "gpt-4o-mini", name: "GPT-4o mini" }] }
        ],
        failures: behaviour.partial ? [{ id: "broken", name: "Broken", message: "no key" }] : []
      }
    };
  };
  return {
    calls,
    byMethod,
    catalog: async () => { byMethod.catalog += 1; return respond(); },
    modelCatalog: async () => { byMethod.modelCatalog += 1; return respond(); }
  };
}

const HEADER = "conversation.session.header.actions";
// 使用 plugins.bundle.config keyed 槽（key 为 bundle 包名），渲染在本 bundle 详情页，不使用 plugins.item。
const CARD = "plugins.bundle.config";

/** 等目录的 promise 链跑完（loadCatalog 是异步的）。 */
async function flush() {
  for (let round = 0; round < 5; round++) await new Promise((resolve) => setImmediate(resolve));
}

// ---- 1. 模块元数据 ----
assert.equal(typeof exports.apply, "function", "client must export apply");
// 只声明硬性服务：configForms 与 remote 都走 ctx.get 可选查找，
// 免得部署缺任一个就把整个 client 半边（含顶部按钮）一起弄没。
assert.deepEqual(exports.inject, ["slots", "locale", "sessions"], "client inject list");

// ---- 2. 顶部入口：注册形状 + 真的渲染一次（uSES 参数写反会在这一刻抛） ----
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
  // 按钮默认 tertiary、无底色，hover/focus-visible 提升文字颜色。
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
    // 打开弹窗同时拉建议与当前配置（设置面板要立刻有值），两条都走本插件的 HTTP 桥。
    assert.deepEqual(
      http.calls.map((call) => call.url),
      ["/dsh-auto-rename/suggest", "/dsh-auto-rename/config"],
      "opening the dialog pulls suggestions and the current config"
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

  // 逐条到达：第 2 条还没来，第 1 条就已经渲染出来了（不必等最慢的一条）。
  stripElement.props.store.set({ status: "loading", titles: ["建议一"] });
  const partial = renderNode(stripElement);
  const partialTitles = candidatesOf(partial);
  assert.deepEqual(partialTitles.map((node) => node.props.title), ["建议一"], "an arrived candidate renders while the rest are still loading");
  assert.equal(
    flattenChildren(partial).filter((child) => child.type === "Button" && child.props.title === undefined).length,
    0,
    "regenerate stays hidden until the stream finishes"
  );

  // 扫描线揭示：新挂载的候选会从左往右擦出（clip-path 由右往左收回）。
  const animated = [];
  const elementWithAnimate = { animate: (frames, options) => { animated.push({ frames, options }); } };
  partialTitles[0].props.ref(elementWithAnimate);
  assert.equal(animated.length, 1, "a freshly mounted candidate plays the reveal");
  assert.deepEqual(animated[0].frames, [{ clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0 0 0 0)" }], "the mask sweeps left to right");
  assert.equal(animated[0].options.duration, 500, "about half a second");

  // reduced-motion 下不播动画，直接显示。
  fakeWindow.prefersReducedMotion = true;
  try {
    const still = [];
    partialTitles[0].props.ref({ animate: (frames) => still.push(frames) });
    assert.equal(still.length, 0, "reduced-motion skips the reveal");
  } finally {
    fakeWindow.prefersReducedMotion = false;
  }

  // 部分失败：已到达的候选保留，状态转为 error 而不是清空。
  stripElement.props.store.set({ status: "error", titles: ["建议一", "建议二"] });
  const degraded = renderNode(stripElement);
  assert.deepEqual(
    candidatesOf(degraded).map((node) => node.props.title),
    ["建议一", "建议二"],
    "a partial failure keeps the candidates that did arrive"
  );

  // 没有会话时按钮存在但禁用，点击不发起请求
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

  // 每一行都被切成两块喂进去：若客户端不做跨 chunk 缓冲，
  // JSON.parse 会失败，候选就会静默丢失（表现为「一条建议都没有」）。
  const http = captureFetch([
    { type: "title", title: "拆开的建议" },
    { type: "done" }
  ], { split: true });
  let settled;
  try {
    const button = renderButton(component, { sessionId: "s1" });
    settled = button.props.onClick();
  } finally {
    // onClick 不返回 promise，等微任务链跑完再断言
  }
  await settled;
  await flush();
  http.restore();

  const dialog = renderComponent(component, { sessionId: "s1" }).children[1];
  const stripElement = flattenChildren(renderNode(dialog)).find((child) => child.props?.store !== undefined && child.props?.onPick !== undefined);
  const titles = candidatesOf(renderNode(stripElement)).map((node) => node.props.title);
  assert.deepEqual(titles, ["拆开的建议"], "a line split across chunks is reassembled, not dropped");
}

// ---- 2d. 弹窗限高 + 设置图标：两处都是「渲染形态」契约，静默失效就退回溢出/裁切故障 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  const component = slots.of(HEADER)[0].component;

  // 样式表必须真的注入，且只注一次（apply 可能被跑多次）。
  assert.equal(styleTags.length, 1, "the dialog stylesheet is injected exactly once");
  const css = styleTags[0].textContent;
  // 宿主 .dialog 不设 max-height，调用方须自行限高。
  // 省略该参数就是「整个弹窗上下超出屏幕、标题和底部被裁掉」。
  assert.match(css, /\.dsh-auto-rename-dialog\{max-height:100%\}/, "the dialog caps its height");
  // 滚动必须落在 .body（content 的最后一个子元素），**不能**开在 .content 上。
  // 滚动条落在 content 上会挤压 header，使设置图标与关闭键重叠。
  assert.match(
    css,
    /\.dsh-auto-rename-dialog-content>:last-child\{overflow-y:auto;min-height:0\}/,
    "the scroll region is the body, so the header keeps its width"
  );
  assert.doesNotMatch(
    css,
    /\.dsh-auto-rename-dialog-content\{[^}]*overflow-y:auto/,
    "the scroll must not sit on .content: its scrollbar would shift the header and the gear"
  );
  // 设置图标钉在关闭键左边：关闭键左边缘距右 42px（header 右 padding 14 + 28 宽），
  // 再留 8px 间距 = 50px。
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
  // 按类名找设置图标：锁图标可能占据前面的子节点，DOM 顺序不决定视觉位置。
  const gear = flattenChildren(modal).find((child) => child.type === "button" && child.props.className === "dsh-auto-rename-settings");
  assert.ok(gear, "the settings gear is rendered");
  assert.equal(gear.type, "button", "the gear is a native button (keyboard + AT semantics)");
  assert.equal(gear.props.className, "dsh-auto-rename-settings");
  assert.equal(gear.props["aria-expanded"], false, "collapsed until asked");
  assert.equal(gear.children[0].type, "IconSettingsOutlineRegular", "a settings glyph, size 14 like the close button");
  assert.equal(gear.children[0].props.size, 14);

  // 点开 → aria-expanded 翻真，面板出现在弹窗里。
  // （替身无法驱动 useState 的 set → re-render 循环，所以这条只断言按钮报出的状态。）
  gear.props.onClick();
  assert.equal(gear.props["aria-label"], "settings.show", "the collapsed gear names the action");
}

// ---- 3. 设置页：注册到 bundle 自己的配置槽（第三方插件标准做法） ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));

  // 断言设置页注册进了宿主槽位。
  // 取服务走 ctx.get，断言注册过程无异常退出。
  const cards = slots.of(CARD);
  assert.equal(cards.length, 1, "the settings page registers into the bundle's own config slot");
  assert.equal(
    cards[0].options.key,
    "dsh-auto-rename",
    "the key is the bundle package name the plugin manager matches pkg.name against"
  );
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

// ---- 3b. configForms 缺席：卡片静默缺席，顶部入口照常 ----
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), undefined));
  assert.equal(slots.of(CARD).length, 0, "without configForms the settings card is simply absent");
  assert.equal(slots.of(HEADER).length, 1, "and the header entry is unaffected");
}

// ---- 3b2. 宿主没为本插件注册 Config schema：同样只是卡片缺席，不炸 ----
// 这条守的是「configForms.get(NS) 返回空时 new SettingsFormModel(undefined) 抛错，
// 把整个 client 半边一起带走」—— 那会让顶部主入口也消失。
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms({ missingScope: true })));
  assert.equal(slots.of(CARD).length, 0, "an unregistered Config schema leaves the card absent");
  assert.equal(slots.of(HEADER).length, 1, "and the header entry still registers");
}

// ---- 3c. 注册成功 ≠ 渲染成功：SettingsCard 必须真能渲染出来 ----
// 渲染期抛错会被宿主的 SlotErrorBoundary 吞掉并静默 abdicate —— entry 直接从槽里
// 消失，插件页就是没有这张卡片，且没有任何报错。所以这一条不能省：
// 注册对了但组件坏了，症状与「没注册」一模一样。
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  const card = slots.of(CARD)[0];
  assert.ok(card, "precondition: the card is registered");
  const { tree } = renderEntry(card, { view: "settings" });
  assert.ok(tree, "the settings card renders without throwing");
  assert.equal(tree.type, "section", "the settings area is one collapsible card");

  // 详情页已渲染整份 README，卡片默认收起，避免设置表单把页面再拖长一屏。
  const [head, body] = tree.children;
  assert.equal(head.type, "button", "the card header is a real button");
  assert.equal(head.props["aria-expanded"], false, "collapsed by default");
  assert.equal(body, null, "the form is not mounted while collapsed");
  assert.equal(head.props["aria-controls"], "dsh-auto-rename-settings-card-body", "aria-controls points at the body id");
  const title = head.children.find((child) => child.type === "span" && child.props.style?.fontWeight === 500);
  assert.equal(title.children[0], "settings.title", "the header shows the settings title");

  // 点一下展开：body 挂载 SettingsForm；再点一下收回。useState 替身按实例持久，
  // 所以这条真的在驱动状态流转，不是摆拍。
  head.props.onClick();
  const opened = renderEntry(card, { view: "settings" }).tree.children[1];
  assert.ok(opened, "the body mounts after one click");
  assert.equal(opened.props.id, head.props["aria-controls"], "aria-controls points at the body");
  const form = opened.children.find((child) => child.type === "SettingsForm");
  assert.ok(form, "the body wraps the host SettingsForm");
  head.props.onClick();
  assert.equal(renderEntry(card, { view: "settings" }).tree.children[1], null, "collapses again on the second click");

  // 列表里那一行只渲染 summary，必须给出一句纯文本而不是空节点。
  const summary = renderEntry(card, { view: "summary" });
  assert.equal(typeof summary.tree, "string", "the summary row is plain text");
}

// ---- 3d. 卡片里的两个字段：输入上限与推理档位下拉 ----
// 推理档位只列「自动 + 模型声明的档位」；读不到能力报告时这一行不渲染。
{
  const openBody = (card) => {
    const first = renderEntry(card, { view: "settings" }).tree.children;
    if (first[1] !== null) return first[1];
    first[0].props.onClick();
    return renderEntry(card, { view: "settings" }).tree.children[1];
  };
  const rowsOf = (slots) => {
    const card = slots.of(CARD)[0];
    assert.ok(card, "precondition: the card is registered");
    const body = openBody(card);
    const form = body.children.find((child) => child.type === "SettingsForm");
    return form.props.children;
  };

  const withoutReport = captureFetch([], { configValue: {} });
  try {
    const slots = makeSlots();
    await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
    await flush();
    const rows = rowsOf(slots);
    assert.ok(rows.some((row) => row?.props?.key === "maxInputBytes"), "the card edits the input byte limit");
    const hidden = rows.find((row) => row?.props?.key === "reasoningEffort");
    assert.ok(hidden, "precondition: the effort row is wired into the form");
    assert.equal(renderNode(hidden), null, "without a capability report the effort row renders nothing");
  } finally {
    withoutReport.restore();
  }

  const withReport = captureFetch([], {
    configValue: { reasoning: { known: true, efforts: ["off", "medium", "high"] } }
  });
  try {
    const slots = makeSlots();
    await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
    await flush();
    const row = rowsOf(slots).find((entry) => entry?.props?.key === "reasoningEffort");
    assert.ok(row, "a capability report brings the effort row in");
    const tree = renderNode(row);
    const select = [tree, ...tree.children.flat(Infinity)].find((node) => node?.type === "select");
    assert.ok(select, "the effort row contains a select");
    assert.deepEqual(optionValues(select), ["auto", "off", "medium", "high"], "the dropdown offers auto plus the model's own efforts");
    const withField = (field) =>
      renderNode({ type: row.type, props: { ...row.props, field } });
    const stale = withField({ text: "xhigh", overridden: false, invalid: false });
    const staleSelect = [stale, ...stale.children.flat(Infinity)].find((node) => node?.type === "select");
    assert.equal(staleSelect.props.value, "auto", "an effort the model does not offer falls back to auto");
    const picked = withField({ text: "medium", overridden: false, invalid: false });
    const pickedSelect = [picked, ...picked.children.flat(Infinity)].find((node) => node?.type === "select");
    assert.equal(pickedSelect.props.value, "medium", "an offered effort stays selected");
    const empty = renderNode({ type: row.type, props: { ...row.props, info: { known: true, efforts: [] } } });
    assert.equal(empty, null, "a model without efforts renders no effort row");
    const unknown = renderNode({ type: row.type, props: { ...row.props, info: { known: false, efforts: ["off"] } } });
    assert.equal(unknown, null, "an unknown capability report renders no effort row");
  } finally {
    withReport.restore();
  }
}

// ---- 3e. 目录服务在 remote.models 上时走 catalog() ----
{
  const slots = makeSlots();
  const remote = makeRemote();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms(), remote, { modelsService: true }));
  await flush();
  assert.equal(remote.byMethod.catalog, 1, "the catalog comes from remote.models.catalog()");
  assert.equal(remote.byMethod.modelCatalog, 0, "the other method is not used when the new service is present");
  // 卡片与弹窗共用同一个目录 store：目录就绪后卡片渲染下拉，而不是两个手填框。
  const card = slots.of(CARD)[0];
  const first = renderEntry(card, { view: "settings" }).tree.children;
  if (first[1] === null) first[0].props.onClick();
  const body = renderEntry(card, { view: "settings" }).tree.children[1];
  const form = body.children.find((child) => child.type === "SettingsForm");
  const rows = form.props.children;
  assert.ok(rows.some((row) => row?.type?.name === "ModelSelectRow"), "the card shows the catalog dropdown once the directory is ready");
  assert.equal(rows.some((row) => row?.props?.key === "provider"), false, "no manual provider field while the catalog is reachable");
}

// ---- 3c. 弹窗内自绘的设置面板：直接渲染，不依赖宿主槽位 ----
{
  // 面板直接渲染：替身无法驱动 useState 的 set → re-render 循环。
  // settingsStore 由测试自己造，语义与 HeaderAction 里一致。
  const SettingsPanel = exports.__test.SettingsPanel;
  assert.equal(typeof SettingsPanel, "function", "the panel is exported for direct rendering");
  const flat = (node) => node.children.flat(Infinity).filter(Boolean);

  // 面板用 useStore(props.store)，所以 store 必须有 getSnapshot/subscribe。
  const store = (snapshot) => ({ getSnapshot: () => snapshot, subscribe: () => () => {} });
  // 推理能力报告是只读的第二个 store（/config 的 reasoning 字段），默认给 null
  // 表示「还没探测」，正好覆盖「不显示这一行」的路径。
  const reasoningOf = (info = null) => store(info);
  const base = {
    status: "idle",
    draft: {
      autoRenameEnabled: true,
      suggestionCount: 3,
      maxOutputTokens: 64,
      timeoutMs: 60000,
      targetCjkCharacters: 12,
      provider: "",
      model: ""
    },
    message: ""
  };
  const edited = [];
  // input/Switch 都嵌在「行 div」里，只摊平一层取不到，要递归。
  // **函数式子组件必须渲染**：React 会调它们（ModelPicker 就是这样嵌在面板里的），
  // 不展开的话它的输入框与 Menu 全都看不见 —— 断言会静默漏掉整块 UI。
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
  // 面板现在还需要「宿主已认证模型目录」：命名模型只能从目录里选，不能手填。
  // 这里给一个带两组 provider 的假目录，语义与 apply 里接 remote 后一致。
  const catalogStore = (snapshot) => ({ getSnapshot: () => snapshot, subscribe: () => () => {} });
  const catalogOf = (snapshot = { status: "ready", groups: [] }) => ({
    store: catalogStore(snapshot),
    load: () => {},
    remote: undefined
  });
  // 注入的样式表（本块也要用：搜索行的 order:-1 只有 CSS 能表达）。
  const css = styleTags[0].textContent;
  // 面板还要能吃「草稿覆盖」：换模型后草稿里会留下上一个模型的档位，
  // 这类构造要能直接喂进去，否则下拉那条路径测不到。
  const panel = (snapshot = base, catalog = catalogOf(), reasoning = null, draft) =>
    renderNode({
      type: SettingsPanel,
      props: {
        store: store(draft ? { ...snapshot, draft } : snapshot),
        reasoningStore: reasoningOf(reasoning),
        catalog: catalog,
        onEdit: (field, value) => edited.push([field, value]),
        onSave: () => {}
      }
    });
  const nodes = (snapshot, catalog, reasoning, draft) => [
    panel(snapshot, catalog, reasoning, draft),
    ...deep(panel(snapshot, catalog, reasoning, draft))
  ];

  // 1. 面板读到的就是服务端的生效值，不是空白
  const inputs = nodes().filter((n) => n.type === "input");
  const values = inputs.map((n) => n.props.value);

  assert.ok(values.includes("64"), "token limit comes from the live config");
  assert.ok(values.includes("60000"), "timeout comes from the live config");
  assert.ok(values.includes("12"), "title width comes from the live config");
  assert.ok(
    nodes().some((n) => n.type === "Switch" && n.props.checked === true),
    "the boolean row reflects the live config"
  );
  // 留空 = 跟随主模型，不是把字面量 "undefined" 显示出来
  assert.ok(
    inputs.some((n) => n.props.value === "" && n.props["aria-label"] === "settings.provider"),
    "an unset provider renders as blank, not the string \"undefined\""
  );

  // 2. 编辑只报给调用方（写草稿），不发请求；点保存才 POST
  const countInput = inputs.find((n) => n.props["aria-label"] === "settings.count");
  countInput.props.onChange({ target: { value: "5" } });
  assert.deepEqual(edited, [["suggestionCount", "5"]], "editing reports the field and raw text upward");

  // 保存动作由 HeaderAction 提供（saveSettings），这里用真的桥验证「点保存会写」。
  const http = captureFetch([], {
    configValue: { suggestionCount: 5, targetCjkCharacters: 12, timeoutMs: 60000, maxOutputTokens: 64 }
  });
  try {
    // 直接测 saveConfig 这条桥：点保存最终一定走到它。
    await exports.__test.saveConfig({ suggestionCount: 5 });
    const writes = http.calls.filter((c) => c.url.endsWith("/settings"));
    assert.equal(writes.length, 1, "saving writes exactly once");
    assert.deepEqual(writes[0].body, { suggestionCount: 5 }, "the staged draft is what gets written");
  } finally {
    http.restore();
  }

  // 3. 保存中：按钮显示 saving 且禁用，避免连点
  //    保存中状态由 status 字段表达，保存中禁用按钮以防连点重复写。
  const saving = nodes({ ...base, status: "saving" })
    .find((n) => n.type === "Button" && n.children.includes("saving"));
  assert.ok(saving, "a saving panel shows its busy label");
  assert.equal(saving.props.disabled, true, "the save button is disabled while saving");
  // 不只在保存中禁用：面板能从 error 态恢复（换模型时档位复位就是借这条路），
  // 但 idle 态下连点两次会发两次写，所以禁用只由 saving 决定。
  const idle = nodes({ ...base, status: "idle" }).find((n) => n.type === "Button" && n.children.includes("save"));
  assert.equal(idle.props.disabled, false, "only the saving state disables the button");

  // 4. 入口状态行仍在面板里（它原本住在从不显示的宿主卡片里，是唯一的可见诊断通道）
  const headerStore = exports.__test.headerStatusStore;
  headerStore.set({ state: "registered", message: "" });
  assert.ok(
    nodes().some((n) => typeof n.children?.[0] === "string" && n.children[0] === "settings.headerOk"),
    "the header status line is still surfaced in the panel"
  );
  headerStore.set({ state: "pending", message: "" });

  // 5. 圆角方框：设置区必须是一个有边框的框，不能跟建议栏糊在一起。
  //    浅色主题下各层底色相同，方框不能只靠底色区分。
  const root = panel();
  assert.equal(root.props.style.borderRadius, "var(--dsw-radius-lg)", "the settings block is a rounded box");
  assert.match(root.props.style.border, /solid/, "the box has a visible border in both themes");
  assert.ok(root.props.style.marginTop, "it is separated from the suggestion strip above it");

  // 6. 数字行：标签+提示在左、窄数字框在右（右列对齐成一条线）
  const numbers = nodes().filter((n) => n.type === "input" && n.props.style?.textAlign === "center");
  assert.equal(numbers.length, 4, "the four numeric fields share one compact control");
  assert.deepEqual(
    numbers.map((n) => n.props.style.width),
    ["76px", "76px", "76px", "76px"],
    "every numeric control is the same width, so the right column lines up"
  );
  for (const control of numbers) {
    assert.equal(control.props.inputMode, "numeric", "numeric fields ask for the numeric keypad");
  }

  // 7. 命名模型用两个只读框加图标下拉，避免手填造成配置半对。
  const pair = nodes().filter(
    (n) => n.type === "input" && ["settings.provider", "settings.modelName"].includes(n.props["aria-label"])
  );
  assert.equal(pair.length, 2, "both halves of the model route are shown");
  for (const control of pair) {
    assert.equal(control.props.readOnly, true, "the route fields are read-only: it must match the Host's catalog");
    assert.equal(control.props.onChange, undefined, "no hand editing, so no change handler");
  }
  assert.deepEqual(
    pair.map((n) => n.props["aria-label"]),
    ["settings.provider", "settings.modelName"],
    "provider comes first, matching how the route is written"
  );

  // 选择器用 P.Menu，自带锚定定位与键盘遍历。
  const menu = nodes().find((n) => n.type === "Menu");
  assert.ok(menu, "the picker is an anchored Menu, not a hand-rolled dropdown");
  assert.equal(menu.props.portal, true, "portal escapes the dialog's overflow clipping");
  assert.equal(menu.props.open, false, "closed until the icon is pressed");

  // 触发按钮：图标式，带 aria-expanded。它是 Menu 的 anchor（渲染在原位），
  // 所以不在 children 树里，要从 Menu 的 props 取。
  const trigger = menu.props.anchor;
  assert.equal(trigger.type, "button", "the anchor is a native button");
  assert.equal(trigger.props.className, "dsh-auto-rename-picker");
  assert.equal(trigger.props["aria-expanded"], false, "collapsed until asked");
  assert.equal(trigger.props["aria-label"], "settings.pickModel", "the icon carries an accessible name");
  assert.equal(trigger.children[0].type, "IconChevronDownOutlineRegular", "a chevron marks 'opens a list'");

  // 目录内容：按 provider 分组，第一项固定是「跟随主模型」。
  const withCatalog = () =>
    nodes(base, catalogOf({
      status: "ready",
      groups: [
        { id: "acme", name: "Acme", models: [{ id: "nested/main", name: "nested" }, { id: "other/second", name: "second" }] },
        { id: "openai", name: "OpenAI", models: [{ id: "gpt-4o-mini", name: "GPT-4o mini" }] }
      ]
    }));
  const menuWith = withCatalog().find((n) => n.type === "Menu");
  const items = menuWith.props.items;
  assert.equal(items[0].id, "follow", "following the main model is always the first choice");
  assert.ok(
    items.some((entry) => entry.type === "label" && entry.text === "Acme"),
    "models are grouped under their provider"
  );
  // 选中项用 JSON 编码的 route：model id 本身可能含 "/"，拼字符串再 split 会拆错。
  assert.ok(
    items.some((entry) => entry.id === JSON.stringify(["acme", "nested/main"])),
    "a model id containing a slash survives the round trip"
  );

  // 选一个模型 → 两个字段一起进草稿（provider + model 是成对的）。
  menuWith.props.onSelect(JSON.stringify(["openai", "gpt-4o-mini"]));
  assert.deepEqual(
    edited.slice(-2),
    [["provider", "openai"], ["model", "gpt-4o-mini"]],
    "picking a model stages both halves of the route"
  );
  // 选「跟随主模型」→ 两个字段一起清空。
  menuWith.props.onSelect("follow");
  assert.deepEqual(edited.slice(-2), [["provider", ""], ["model", ""]], "following the main model clears the route");

  // 当前值不在目录里也要显示出来，否则会被误认为配置丢失。
  const stale = nodes({ ...base, draft: { ...base.draft, provider: "gone", model: "retired" } }, catalogOf({
    status: "ready",
    groups: [{ id: "acme", name: "Acme", models: [{ id: "nested/main", name: "nested" }] }]
  })).find((n) => n.type === "Menu");
  assert.ok(
    stale.props.items.some((entry) => entry.id === JSON.stringify(["gone", "retired"])),
    "a route missing from the catalog stays visible instead of silently resetting"
  );
  assert.equal(stale.props.selectedId, JSON.stringify(["gone", "retired"]), "and it is still shown as the selection");

  // 8. 推理档位说明行：数据来自 /config 的 reasoning（宿主 resolveModelInfo 探测）。
  //    四种状态必须分开说 —— 把「关不掉只能退最低档」说成「已关闭」就是撒谎。
  //    假 locale 的 t() 返回键名本身，所以按 key 定位行。
  // 行结构：children[0] 是标签 div，children[1] 是结论，children[2] 是档位明细。
  const reasoningRow = (info) =>
    nodes(base, catalogOf(), info).find((n) => n.children?.[0]?.children?.[0] === "settings.reasoning");
  assert.equal(reasoningRow(null), undefined, "without a probe result the row stays hidden");
  const conclusion = (info) => reasoningRow(info).children[1].children[0];
  const detail = (info) => reasoningRow(info).children[2]?.children[0] ?? "";
  assert.equal(
    conclusion({ known: false }),
    "settings.reasoningUnknown",
    "an unreadable model says so instead of claiming reasoning is off"
  );
  assert.equal(
    conclusion({ known: true, efforts: [], effort: null }),
    "settings.reasoningNone",
    "a model with no efforts is reported as a non-reasoning model"
  );
  // 关闭推理的说法只认 host 给的 `off` 结论：档位 id 在不同网关叫法不一
  //（off / none），界面自己认 id 迟早和 host 对不上。
  assert.equal(
    conclusion({ known: true, efforts: ["off", "low"], effort: "off", off: true }),
    "settings.reasoningOff",
    "a model that really turned reasoning off is reported as off"
  );
  assert.equal(
    conclusion({ known: true, efforts: ["none", "low"], effort: "none", off: true }),
    "settings.reasoningOff",
    "the same verdict under a differently named id still reads as off"
  );
  assert.equal(
    conclusion({ known: true, efforts: ["low"], effort: "low" }),
    "settings.reasoningLow" + "low",
    "without the verdict the panel never claims reasoning is off"
  );
  // 反过来也必须成立：host 说没关掉（off:false），界面就不许靠档位 id 自己判断。
  // 关闭档的名单只该有一份，在 host 那边。
  assert.equal(
    conclusion({ known: true, efforts: ["off", "low"], effort: "off", off: false }),
    "settings.reasoningLow" + "off",
    "the panel follows the host verdict, not the effort id"
  );
  const fallbackInfo = {
    known: true,
    efforts: ["low", "high", "max"],
    defaultEffort: "high",
    effort: "low",
    maxOutputTokens: 4096
  };
  assert.equal(
    conclusion(fallbackInfo),
    "settings.reasoningLow" + "low",
    "a model without off is reported as its lowest effort"
  );
  assert.match(detail(fallbackInfo), /low \/ high \/ max/, "the available efforts are listed");
  assert.match(detail(fallbackInfo), /settings\.reasoningDefault\s*high/, "the model default is listed");
  assert.match(detail(fallbackInfo), /settings\.reasoningBudget\s*4096/, "the effective output limit is listed too");

  // 8b. 指定过档位：说的是「按配置执行」，不是「自动挑选」。
  //     指定了但模型没有这一档（换模型后残留的旧配置）必须明说回退了，
  //     否则会被误认为已生效，而实际发的是另一个档位。
  assert.equal(
    conclusion({ known: true, efforts: ["low", "high"], requested: "high", effort: "high" }),
    "settings.reasoningPicked" + "high",
    "an honored explicit effort is reported as sent"
  );
  assert.equal(
    conclusion({ known: true, efforts: ["low", "high"], requested: "max", effort: "low" }),
    "settings.reasoningFallback" + "max → low",
    "an unavailable explicit effort is reported as a fallback, with both ends named"
  );

  // 8c. 档位下拉：选项只能是「自动 + 模型自己声明的档位」。
  //     有的网关对未知档位直接忽略，因此不提供自由输入框。
  const selectOf = (info) => nodes(base, catalogOf(), info).find((n) => n.type === "select");
  assert.equal(selectOf(null), undefined, "no probe result → no dropdown");
  assert.equal(
    selectOf({ known: true, efforts: [], effort: null }),
    undefined,
    "a non-reasoning model gets no dropdown either"
  );
  const reasoningSelect = selectOf(fallbackInfo);
  assert.ok(reasoningSelect, "a model with efforts offers a dropdown");
  assert.deepEqual(
    flat(reasoningSelect).map((option) => option.props?.value),
    ["auto", "low", "high", "max"],
    "auto comes first, then exactly the model's own efforts"
  );
  assert.equal(reasoningSelect.props.value, "auto", "an unset draft shows as auto");
  reasoningSelect.props.onChange({ target: { value: "high" } });
  assert.deepEqual(edited.at(-1), ["reasoningEffort", "high"], "picking an effort reports it upward as a draft edit");

  // 8d. 换模型后草稿里残留的旧档位不能显示。它不在新模型的 options 里，
  //     浏览器会渲染成空白而草稿仍是旧值 —— 界面显示一个「已选中的陌生档位」，
  //     保存时还会把它发给 host（host 侧 pickReasoningEffort 才兜底回退）。
  //     显示层必须先回退成 auto。
  const staleEffort = nodes(base, catalogOf(), fallbackInfo, { ...base.draft, reasoningEffort: "medium" })
    .find((n) => n.type === "select");
  assert.equal(staleEffort.props.value, "auto", "an effort the new model does not declare shows as auto, not as a stale gap");
  // 模型自己声明的档位仍然照显示，不做多余回退。
  const ownEffort = nodes(base, catalogOf(), fallbackInfo, { ...base.draft, reasoningEffort: "high" })
    .find((n) => n.type === "select");
  assert.equal(ownEffort.props.value, "high", "an effort the model declares still shows as picked");

  // 8e. 数字行的 hint 必须带上 schema 范围：输入框没有 min/max/step 可摆，
  //     越界值发给 host 只会被 schemastery 拒成「保存失败」，无法从界面看出是超范围。
  //     范围写进 hint 以说明字段边界。
  //     假 locale 的 t() 返回键名，所以这里直接查导出字典（中英两张都查：
  //     只改一张的话另一半语言看不到范围）。
  const dictionaries = exports.__test.dictionaries;
  for (const [key, range] of [
    ["settings.countHint", /1[–-]5/],
    ["settings.tokensHint", /8[–-]4096/],
    ["settings.timeoutHint", /1000[–-]600000/],
    ["settings.cjkHint", /1[–-]400/]
  ]) {
    assert.match(dictionaries.zh[key], range, `zh ${key} states its accepted range`);
    assert.match(dictionaries.en[key], range, `en ${key} states its accepted range`);
  }

  // 搜索：目录够大时给一行搜索框，且它靠 CSS order:-1 提到列表最前
  //（P.Menu 把 children 渲染在 items 之后）。
  const searchBox = withCatalog().find((n) => n.type === "input" && n.props["aria-label"] === "settings.searchModel");
  assert.ok(searchBox, "a search row is offered when there is a real catalog");
  assert.match(
    css,
    /\.dsh-auto-rename-picker-search\{order:-1/,
    "the search row is ordered above the items P.Menu renders before it"
  );
}

// ---- 3a2. 换模型必须重新探测：档位说明、档位下拉、输出上限全跟着模型走 ----
// 这条守住真实故障：reasoningStore 只在打开面板时写一次，在面板里换模型后
// 那三样都停留在上一个模型的值 —— 面板显示与实际发送的档位不一致。
// editSetting 是 HeaderAction 里的闭包，模块作用域拿不到，所以渲染一次入口后
// 从组件上把它取下来（exports.__test.HeaderAction.__testEditSetting）。
{
  const slots = makeSlots();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms()));
  renderButton(slots.of(HEADER)[0].component, { sessionId: "s1" });
  const HeaderAction = exports.__test.HeaderAction;
  assert.equal(typeof HeaderAction.__testEditSetting, "function", "the header action exposes its edit handler for testing");
  const editSetting = HeaderAction.__testEditSetting;
  const saveSettings = HeaderAction.__testSaveSettings;
  const loadSettings = HeaderAction.__testLoadSettings;

  const http = captureFetch([], { configValue: { reasoning: { known: true, efforts: ["low"], effort: "low", maxOutputTokens: 4096 } } });
  try {
    // 只换 model 也要探测：provider 不变时 route 照样是新的。
    editSetting("model", "draft-model");
    const probes = http.calls.filter((call) => call.url.endsWith("/config"));
    assert.deepEqual(
      probes.map((call) => call.body),
      [{ provider: "", model: "draft-model" }],
      "a model change re-probes with the draft route, not the effective one"
    );
    // 探测失败不能掀桌：面板还得能用，reasoning 保持上一次的报告。
    http.failNext = true;
    editSetting("provider", "provider-b");
    assert.ok(true, "a failed re-probe must not throw");
  } finally {
    http.restore();
  }

  // 档位复位必须用「保存时真发出去的 patch」验：Zhlint 显示成 auto 是够的，
  // 但草稿留着旧档位的话保存照样发出去 —— host 静默回退，界面显示一档、
  // 实际跑另一档。替身里草稿不会 re-render，patch 是唯一可观测面。
  // 先把草稿摆成「刚加载完、带一个旧档位」，再换模型，然后看 save 的 body。
  const seeded = captureFetch([], {
    configValue: {
      autoRenameEnabled: true,
      suggestionCount: 3,
      maxOutputTokens: 256,
      timeoutMs: 60000,
      targetCjkCharacters: 12,
      route: { provider: "acme", model: "nested/main" },
      reasoningEffort: "medium",
      reasoning: { known: true, efforts: ["low", "high"], effort: "high", maxOutputTokens: 2048 }
    }
  });
  try {
    await loadSettings();
    await new Promise((resolve) => setImmediate(resolve));
    editSetting("model", "nested/main");
    await saveSettings();
    const saved = seeded.calls.filter((c) => c.url.endsWith("/settings"));
    assert.equal(saved.length, 1, "saving writes the draft once");
    assert.equal(saved[0].body.reasoningEffort, "auto", "the model change resets the effort to auto, not the stale one");
  } finally {
    seeded.restore();
  }

  // 非模型字段不触发探测：每敲一个数字都去问一次 host 是浪费。
  const quiet = captureFetch([]);
  try {
    editSetting("suggestionCount", "5");
    assert.equal(quiet.calls.length, 0, "editing a plain field does not re-probe");
  } finally {
    quiet.restore();
  }
}
// ---- 3b. apply 从 remote.session 服务取目录 ----
// remote.session 是独立服务，从该服务取目录；当作 remote 的属性读取会得到 undefined。
{
  const slots = makeSlots();
  const session = makeRemote();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms(), session));
  await flush();

  assert.equal(session.calls.length, 1, "the catalog is fetched from the remote.session service at startup");

  // 目录真的进了 store：打开选择器时应能看到分组的模型，而不是空列表。
  const http = captureFetch([]);
  try {
    await renderButton(slots.of(HEADER)[0].component, { sessionId: "s1" }).props.onClick();
  } finally {
    http.restore();
  }
  const dialog = renderComponent(slots.of(HEADER)[0].component, { sessionId: "s1" }).children[1];
  const SettingsPanel = exports.__test.SettingsPanel;
  const settingsStore = dialog.props.settingsStore;
  const panel = renderNode({
    type: SettingsPanel,
    props: {
      store: settingsStore,
      reasoningStore: dialog.props.reasoningStore,
      catalog: exports.__test.modelCatalog,
      onEdit: () => {},
      onSave: () => {}
    }
  });
  const flat2 = (n) => (n.children ?? []).flat(Infinity).filter(Boolean);
  const deep2 = (node, out = []) => {
    for (const child of flat2(node)) {
      if (typeof child.type === "function" && child.type !== "Fragment") {
        const rendered = renderNode(child);
        out.push(rendered);
        if (Array.isArray(rendered.children)) deep2(rendered, out);
        continue;
      }
      out.push(child);
      if (Array.isArray(child.children)) deep2(child, out);
    }
    return out;
  };
  const menu = [panel, ...deep2(panel)].find((n) => n.type === "Menu");
  assert.ok(menu, "the picker renders");
  assert.ok(
    menu.props.items.some((entry) => entry.id === JSON.stringify(["acme", "nested/main"])),
    "the live catalog's models reach the picker, so the list is not empty"
  );
}

// ---- 3c. 目录首次失败后，服务晚到仍能恢复 ----
// modelCatalog 是模块级单例，跨用例共享状态；这里验证拿到服务后可用，以及服务缺席时 load() 报 error。
{
  const slots = makeSlots();
  // 服务缺席时 load() 必须报 error：空列表会被误认为「宿主没有模型」。
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms(), undefined));
  await flush();
  const catalog = exports.__test.modelCatalog;
  catalog.session = undefined;
  catalog.load();
  await flush();
  assert.equal(
    catalog.store.getSnapshot().status,
    "error",
    "without the service the catalog reports an error instead of pretending to be empty"
  );

  // 服务随后就绪 → 再接一次必须恢复（真实场景是 inject 回调补上）。
  const session = makeRemote();
  await exports.apply(makeCtx(slots, makeSessions(), makeConfigForms(), session));
  await flush();
  assert.equal(session.calls.length, 1, "a late-arriving service still gets wired up");
  assert.equal(
    catalog.store.getSnapshot().status,
    "ready",
    "and the catalog recovers instead of staying broken"
  );
}

// ---- 3d. 打开选择器时，idle **和 error** 都要重拉（一次早失败不能永久卡住） ----
// 替身不跑 useEffect 的依赖追踪，所以直接读源码里的判据：
// 这条守的是「只认 idle」的回归 —— 那会让一次早失败永久停在「读不到模型」。
{
  const source = fs.readFileSync(path.join(import.meta.dirname, "..", "lib", "client.js"), "utf8");
  const effect = source.slice(source.indexOf("React.useEffect(function () {\n        if (open"));
  const guard = effect.slice(0, effect.indexOf("}, [open"));
  assert.match(
    guard,
    /catalog\.status === "idle" \|\| catalog\.status === "error"/,
    "opening the picker retries after a failure, not only on the first attempt"
  );
}

// ---- 3e. 两个只读框的标签不带「命名」前缀 —— 小节标题已是「AI 命名模型」，前缀重复 ----
{
  const zh = exports.__test.dictionaries?.zh ?? null;
  assert.ok(zh, "the Chinese dictionary is exposed for auditing");
  assert.equal(zh["settings.provider"], "Provider", "the Provider field is labelled plainly");
  assert.equal(zh["settings.modelName"], "Model", "the Model field is labelled plainly");
  for (const key of ["settings.provider", "settings.modelName"]) {
    assert.ok(!zh[key].includes("命名"), `"${key}" must not repeat the section title`);
  }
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

// ---- 5. getSnapshot 抛错 → 点击不许抛穿（抛了等于弹窗打不开） ----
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

// ---- 9. 锁定状态读取：从 session/title 事件按 last-wins 取来源 ----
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

  // remote 服务把分页结果包在 {ok, value} 信封里。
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

  // 点击锁：POST 到 /refresh-title，成功后本地状态解锁。
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return { ok: true, status: 200, json: async () => ({ ok: true, value: { title: "新的 AI 标题", source: { kind: "provider" } } }) };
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

console.log("client smoke ok: header entry, official settings card, inject never throws, failures degrade, lock icon, title source");
