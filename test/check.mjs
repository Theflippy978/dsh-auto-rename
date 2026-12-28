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
  AUTO_EFFORT,
  DEFAULTS,
  REASONING_TOKEN_FLOOR,
  buildShortenPrompt,
  buildSystemPrompt,
  clampTitle,
  clipMessagesToBytes,
  describeReasoning,
  frameMessages,
  frameShorten,
  pickReasoningEffort,
  pickRecentMessages,
  readVolatile,
  reasoningBudget,
  resolveConfig,
  stripEmoji,
  titleExceedsBudget,
  titleFromOutput,
  titleFromResponse,
  titleWidthUnits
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
assert.deepEqual(empty, { ...DEFAULTS, route: undefined, targetWords: 4 }, "empty config keeps defaults and derives targetWords");
assert.equal(empty.suggestionCount, 3);
assert.equal(empty.maxInputBytes, 4096);
assert.equal(empty.timeoutMs, 60000);
assert.equal(empty.allowUnlock, true);
assert.equal(empty.autoRenameEnabled, true);
assert.equal(empty.targetWords, 4);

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

// ---- 显示宽度与缩短提示词 ----
assert.equal(titleWidthUnits(12), 24);
assert.equal(titleExceedsBudget("一二三四五六七八九十十一"), false);
assert.equal(titleExceedsBudget("一二三四五六七八九十十一十"), true);
assert.equal(clampTitle("一二三四五六七八九十十一十"), "一二三四五六七八九十十一");
assert.equal(clampTitle("aVeryLongIdentifierWithoutAnySpacesAtAll").length, 24);
assert.equal(clampTitle("hello world again and again", 2), "hell");
assert.ok(buildShortenPrompt().includes("12 CJK characters"));
assert.ok(frameShorten("旧标题").includes("旧标题"));

// ---- buildSystemPrompt / frameMessages ----
const prompt = buildSystemPrompt(resolveConfig({ targetCjkCharacters: 8 }));
assert.ok(prompt.includes("about 2 words"), "the prompt must carry the derived word target");
assert.ok(prompt.includes("8 CJK characters"), "the prompt must carry the CJK target");
assert.ok(prompt.includes("Do not include emojis"), "the prompt must forbid emoji up front");
assert.ok(!prompt.includes("currentTitle"), "a fresh title has no anchor");
assert.ok(buildSystemPrompt(resolveConfig(), true).includes("currentTitle"), "an anchored title adds stability rules");

const rows = [{ seq: 1, text: "第一句" }];
assert.equal(
  frameMessages(rows),
  `Generate the session title from this JSON array of human messages:\n${JSON.stringify(rows)}`
);
assert.equal(
  frameMessages(rows, "旧标题"),
  `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle: "旧标题", messages: rows })}`
);

// ---- clipMessagesToBytes：按真实拼帧长度收敛 ----
const many = Array.from({ length: 50 }, (_, index) => ({
  seq: index + 1,
  text: `第 ${index} 条\n"引用" & 路径\n`.repeat(20)
}));
const clipped = clipMessagesToBytes(many, 4096);
assert.equal(clipped.length, many.length);
assert.ok(Buffer.byteLength(frameMessages(clipped, "旧标题"), "utf8") <= 4096);

// ---- 推理档位、预算与 provider/model 成对校验 ----
assert.equal(pickReasoningEffort(undefined, "auto"), undefined, "unknown capability sends no effort");
const levels = { reasoning: { efforts: [{ id: "low" }, { id: "high" }], defaultEffort: "low" } };
assert.equal(pickReasoningEffort(levels, "auto"), "low", "auto falls back to the lowest level");
assert.equal(pickReasoningEffort(levels, "high"), "high", "an explicit supported level is kept");
assert.equal(pickReasoningEffort(levels, "bogus"), "low", "an unsupported level falls back to auto");
assert.equal(
  pickReasoningEffort({ reasoning: { efforts: [{ id: "off" }, { id: "high" }] } }, "auto"),
  "off",
  "auto turns reasoning off when offered"
);
assert.equal(reasoningBudget(levels, 256, "auto"), REASONING_TOKEN_FLOOR, "reasoning raises the output cap");
assert.equal(
  reasoningBudget({ reasoning: { efforts: [{ id: "off" }] } }, 256, "auto"),
  256,
  "an off level keeps the configured cap"
);
assert.equal(reasoningBudget({ reasoning: { efforts: [] } }, 256, "auto"), 256, "a non-reasoning model keeps the configured cap");
assert.equal(reasoningBudget(undefined, 256, "auto"), REASONING_TOKEN_FLOOR, "unknown capability raises the cap conservatively");
const report = describeReasoning(levels, 256, "auto");
assert.equal(report.known, true);
assert.deepEqual(report.efforts, ["low", "high"]);
assert.equal(report.defaultEffort, "low");
assert.equal(report.requested, AUTO_EFFORT);
assert.equal(report.effort, "low");
assert.equal(report.off, false);
assert.equal(report.maxOutputTokens, REASONING_TOKEN_FLOOR);
assert.equal(resolveConfig({ provider: "acme", model: "m" }).route.provider, "acme");
assert.equal(resolveConfig({ provider: "acme", model: "m" }).modelSource, "custom", "a configured route is custom");
assert.equal(resolveConfig({ modelSource: "auxiliary" }).modelSource, "auxiliary", "the auxiliary source is preserved");
assert.equal(resolveConfig({ modelSource: "auxiliary" }).route, undefined, "the auxiliary source has no fixed route");
assert.equal(
  resolveConfig({ modelSource: "auxiliary", provider: "acme", model: "m" }).modelSource,
  "auxiliary",
  "the auxiliary source wins over a leftover route"
);
assert.throws(() => resolveConfig({ provider: "acme" }), /configured together/, "provider without model is rejected");
assert.throws(() => resolveConfig({ model: "m" }), /configured together/, "model without provider is rejected");

console.log("check ok: config + messages + width + shorten + title parsing");
