/**
 * 纯逻辑层自检：配置合并、源消息挑选与标题解析。
 *
 * 无框架、无 fixture，直接 `node test/check.mjs`。
 * 这些地方写错时不会报错，只会表现为「拿不到消息所以没有建议」或
 * 「标题里混入标记」，所以必须由断言守住。
 */

import assert from "node:assert/strict";
import { createRequire } from "node:module";
import {
  DEFAULTS,
  SUGGEST_TARGET_CJK_CHARACTERS,
  SUGGEST_TARGET_WORDS,
  buildSystemPrompt,
  frameMessages,
  pickRecentMessages,
  readVolatile,
  resolveConfig,
  stripEmoji,
  titleFromOutput,
  titleFromResponse
} from "../lib/config.js";

// ---- readVolatile：schemastery volatile 引用必须解包 ----
{
  let z;
  try {
    z = createRequire(import.meta.url)("@deepseek-ai/schemastery");
  } catch {
    z = undefined;
  }
  if (z === undefined) {
    console.log("check: schemastery not linked, volatile regression check skipped");
  } else {
    const Schema = z.default ?? z;
    const VolatileConfig = Schema.object({
      suggestionCount: Schema.number().step(1).min(1).max(5).volatile(),
      allowUnlock: Schema.boolean().volatile()
    });
    const resolved = VolatileConfig({ suggestionCount: 4 });
    // 先确认前提成立：未解包时确实是对象
    assert.equal(typeof resolved.suggestionCount, "object", "volatile value must be a ref object (premise)");
    assert.equal(readVolatile(resolved.suggestionCount), 4, "readVolatile must unwrap the ref");
    assert.equal(resolveConfig(resolved).suggestionCount, 4, "resolveConfig must unwrap volatile refs");
    assert.equal(typeof resolveConfig(resolved).suggestionCount, "number");
    // 未设置的 volatile 字段解出来是 undefined，不能覆盖默认值
    assert.equal(resolveConfig(resolved).allowUnlock, DEFAULTS.allowUnlock);
  }
}

// ---- readVolatile：裸值原样返回 ----
assert.equal(readVolatile(5), 5);
assert.equal(readVolatile("x"), "x");
assert.equal(readVolatile(true), true);
assert.equal(readVolatile(undefined), undefined);
assert.equal(readVolatile(null), undefined);
assert.equal(readVolatile({ get: () => 42 }), 42);

// ---- resolveConfig ----
const empty = resolveConfig();
assert.deepEqual(empty, { ...DEFAULTS }, "empty config keeps defaults");
assert.equal(empty.suggestionCount, 3);
assert.equal(empty.maxInputBytes, 4096);
assert.equal(empty.timeoutMs, 60000);
assert.equal(empty.allowUnlock, true);

const overridden = resolveConfig({ suggestionCount: 2, allowUnlock: false });
assert.equal(overridden.suggestionCount, 2);
assert.equal(overridden.allowUnlock, false);
assert.equal(overridden.maxInputBytes, DEFAULTS.maxInputBytes);

// undefined 值不得覆盖默认（schemastery volatile 未设置时就是 undefined）
assert.equal(resolveConfig({ suggestionCount: undefined }).suggestionCount, DEFAULTS.suggestionCount);

// ---- pickRecentMessages ----
assert.deepEqual(
  pickRecentMessages([{ seq: 1, text: "a" }, { seq: 2, text: "b" }, { seq: 3, text: "c" }], 2),
  [{ seq: 2, text: "b" }, { seq: 3, text: "c" }],
  "must take the most recent rows in chronological order"
);
assert.deepEqual(pickRecentMessages([{ seq: 1, text: "a" }], 3), [{ seq: 1, text: "a" }]);
assert.deepEqual(pickRecentMessages([{ seq: 1, text: "  " }, { seq: 2, text: "b" }], 1), [{ seq: 2, text: "b" }]);
assert.deepEqual(pickRecentMessages([], 3), []);
assert.deepEqual(pickRecentMessages(undefined, 3), []);

// 字节预算：多条长消息必须整体落在 maxInputBytes 内。
const long = "问".repeat(2000); // 每个 3 字节
const budgeted = pickRecentMessages(
  [{ seq: 1, text: long }, { seq: 2, text: long }, { seq: 3, text: long }],
  3,
  4096
);
assert.equal(budgeted.length, 3);
assert.ok(
  Buffer.byteLength(JSON.stringify(budgeted), "utf8") <= 4096,
  `framed input must fit maxInputBytes, got ${Buffer.byteLength(JSON.stringify(budgeted), "utf8")}`
);
assert.deepEqual(budgeted.map((row) => row.seq), [1, 2, 3]);

// ---- titleFromOutput：模型不守「只回一行」时只认第一行 ----
assert.equal(titleFromOutput("重构插件接线"), "重构插件接线");
assert.equal(titleFromOutput("重构插件接线\n\n说明：改了 provider"), "重构插件接线");
assert.equal(titleFromOutput("  前后空白  "), "前后空白");
assert.equal(titleFromOutput("**重构插件接线**"), "重构插件接线");
assert.equal(titleFromOutput("*单个星号*"), "单个星号");
assert.equal(titleFromOutput("**a** and **b**"), "**a** and **b**");
assert.equal(titleFromOutput(""), "");
assert.equal(titleFromOutput(undefined), "");

// ---- titleFromOutput：剥掉 emoji 与图形符号 ----
assert.equal(titleFromOutput("修复登录 Bug 🐛"), "修复登录 Bug");
assert.equal(titleFromOutput("🎉 发布新版本"), "发布新版本");
assert.equal(titleFromOutput("标题🇨🇳测试"), "标题测试");
assert.equal(titleFromOutput("标题\r\n第二行🎉"), "标题");
assert.equal(titleFromOutput("🎉🐛🚀"), "");
assert.equal(stripEmoji("a👍b"), "ab");
assert.equal(stripEmoji(undefined), "");

// ---- titleFromResponse：收尾判定 ----
const textBlock = (text) => ({ type: "text", text });
assert.equal(
  titleFromResponse({ finish: { kind: "stop" }, blocks: [textBlock("会话标题")] }),
  "会话标题"
);
assert.equal(
  titleFromResponse({ finish: { kind: "stop" }, blocks: [textBlock("会话"), textBlock("标题")] }),
  "会话 标题"
);
assert.throws(
  () => titleFromResponse({ finish: { kind: "tool-calls" }, blocks: [] }),
  /must contain text only/
);
assert.throws(
  () => titleFromResponse({ finish: { kind: "max-tokens" }, blocks: [] }),
  /reached maxOutputTokens/
);
assert.throws(() => titleFromResponse({ finish: { kind: "error" }, blocks: [] }), /unexpected finish/);
assert.throws(
  () => titleFromResponse({ finish: { kind: "stop" }, blocks: [{ type: "tool-call" }] }),
  /must contain text only/
);
assert.throws(() => titleFromResponse({ finish: { kind: "stop" }, blocks: [] }), /produced no text/);
assert.throws(
  () => titleFromResponse({ finish: { kind: "stop" }, blocks: [textBlock("   ")] }),
  /produced no text/
);

// ---- buildSystemPrompt / frameMessages ----
const prompt = buildSystemPrompt();
assert.ok(prompt.includes(`about ${SUGGEST_TARGET_WORDS} words`), "the prompt must carry the word target");
assert.ok(prompt.includes(`${SUGGEST_TARGET_CJK_CHARACTERS} CJK characters`), "the prompt must carry the CJK target");
assert.ok(prompt.includes("Do not include emojis"), "the prompt must forbid emoji up front");
assert.ok(!prompt.includes("currentTitle"), "suggestions are generated fresh without an anchor");

const rows = [{ seq: 1, text: "第一句" }];
assert.equal(
  frameMessages(rows),
  `Generate the session title from this JSON array of human messages:\n${JSON.stringify(rows)}`
);

console.log("check ok: resolveConfig + pickRecentMessages + titleFromOutput + titleFromResponse + prompt");