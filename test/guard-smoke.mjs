/**
 * 标题防护冒烟：用替身执行模块验证返回形状、重试、预算放大、输出清洗与缩短重试。
 */

import assert from "node:assert/strict";
import {
  DEFAULTS,
  buildShortenPrompt,
  buildSystemPrompt,
  clampTitle,
  frameMessages,
  frameShorten,
  stripEmoji,
  titleExceedsBudget,
  titleFromOutput,
  titleFromResponse
} from "../lib/config.js";
import { guardedGenerate } from "../lib/guard.js";

/** 宽度与清洗口径 */
{
  assert.equal(stripEmoji("标题 🚀 测试"), "标题  测试");
  assert.equal(titleFromOutput("**标题**\n解释"), "标题");
  assert.equal(titleFromResponse({
    finish: { kind: "stop" },
    blocks: [{ type: "text", text: "**修复 🚀 解析器**\n细节" }]
  }), "修复  解析器");
  assert.throws(() => titleFromResponse({ finish: { kind: "max-tokens" }, blocks: [] }), /maxOutputTokens/);
  assert.throws(() => titleFromResponse({ finish: { kind: "tool-calls" }, blocks: [] }), /text only/);

  assert.equal(titleExceedsBudget("一二三四五六七八九十十一十二"), true);
  assert.equal(titleExceedsBudget("短标题"), false);
  assert.equal(clampTitle("一二三四五六七八九十十一十二三四五"), "一二三四五六七八九十十一");
  assert.equal(clampTitle("hello world again and again"), "hello world again and");
  assert.equal(clampTitle("aVeryLongIdentifierWithoutAnySpacesAtAll").length, 24);
  assert.ok(buildShortenPrompt().includes("CJK characters"));
  assert.ok(frameShorten("标题").includes("标题"));
}

/** provider 返回 { title, messageSeqs, model } 时完成清洗与宽度约束 */
const request = {
  session: { id: "s1", append() {} },
  messages: [{ seq: 1, text: "问题" }],
  signal: new AbortController().signal
};

function makeDeps(overrides = {}) {
  const calls = [];
  const mod = {
    resolveSessionTitleLlmConfig: (c) => c,
    executeSessionTitleLlm: async (ctx, execution, req, titleProvider, prepared) => {
      calls.push({ execution, titleProvider, prepared });
      return overrides.response ?? {
        finish: { kind: "stop" },
        blocks: [{ type: "text", text: overrides.text ?? "新标题" }],
        model: { provider: "p", model: "m" }
      };
    }
  };
  return {
    calls,
    deps: {
      ctx: {},
      titleProvider: "title-provider",
      loadModule: async () => mod,
      getConfig: () => ({ ...DEFAULTS, ...overrides.config }),
      prepared: {
        slot: { resolve: async () => ({}) },
        maxTokens: overrides.maxTokens,
        system: buildSystemPrompt(),
        input: frameMessages(request.messages),
        messageSeqs: [1]
      },
      ...overrides
    }
  };
}

{
  const { deps, calls } = makeDeps();
  let attempts = 0;
  const result = await guardedGenerate(async () => {
    attempts++;
    return { title: "**模型标题 🚀**", messageSeqs: [1], model: { provider: "p", model: "m" } };
  }, request, deps);
  assert.equal(attempts, 1, "first success never retries");
  assert.equal(result.title, "模型标题", "provider result is cleaned");
  assert.equal(result.model.model, "m", "provider model is preserved");
  assert.equal(calls.length, 0, "no extra model call on a short clean title");
}

{
  const { deps, calls } = makeDeps({ text: "放大预算后的标题" });
  let attempts = 0;
  const result = await guardedGenerate(async () => {
    attempts++;
    if (attempts === 1) throw new Error("SESSION_TITLE_TIMEOUT");
    return { title: "模型标题", messageSeqs: [1] };
  }, request, deps);
  assert.equal(attempts, 1, "first provider is called once");
  assert.equal(calls.length, 1, "retry uses the shared execution module");
  assert.equal(calls[0].execution.maxOutputTokens, DEFAULTS.maxOutputTokens, "retry uses configured output budget");
  assert.equal(calls[0].titleProvider, "title-provider", "retry keeps the provider identity");
  assert.equal(result.title, "放大预算后的标题");
}

{
  const { deps, calls } = makeDeps({ text: "短标题" });
  const long = "一二三四五六七八九十十一十二三四五";
  const result = await guardedGenerate(async () => ({
    title: long,
    messageSeqs: [1],
    model: { provider: "p", model: "m" }
  }), request, deps);
  assert.equal(calls.length, 1, "overlong title triggers one shorten call");
  assert.equal(calls[0].prepared.system, buildShortenPrompt());
  assert.equal(calls[0].prepared.input, frameShorten(long));
  assert.equal(result.title, "短标题");
}

{
  const { deps, calls } = makeDeps();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    guardedGenerate(async () => { throw new Error("aborted"); }, { ...request, signal: controller.signal }, deps),
    /aborted/
  );
  assert.equal(calls.length, 0, "upstream cancellation skips retry");
}

{
  const { deps, calls } = makeDeps({ text: "沿用原提示词的标题" });
  await guardedGenerate(async () => { throw new Error("TIMEOUT"); }, request, deps);
  assert.equal(calls[0].prepared.system, buildSystemPrompt(), "retry reuses the prepared prompt");
  assert.equal(calls[0].prepared.input, frameMessages(request.messages), "retry reuses the prepared input");
}

{
  const { deps, calls } = makeDeps({ text: "放大预算后的重试标题", maxTokens: 4096 });
  await guardedGenerate(async () => { throw new Error("SESSION_TITLE_TIMEOUT"); }, request, deps);
  assert.equal(calls[0].execution.maxOutputTokens, 4096, "retry uses the raised reasoning budget");
}

{
  const { deps, calls } = makeDeps({ text: "超时后重试的标题", config: { timeoutMs: 1 } });
  let attempts = 0;
  const result = await guardedGenerate(async () => {
    attempts++;
    await new Promise((resolve) => setTimeout(resolve, 10));
    throw new Error("attempt timed out");
  }, request, deps);
  assert.equal(attempts, 1, "the first provider call is attempted once");
  assert.equal(calls.length, 1, "a timed-out attempt retries through the shared execution");
  assert.equal(result.title, "超时后重试的标题");
}

console.log("guard smoke ok: width clamp, cleaning, retry, budget, shorten, cancellation");
