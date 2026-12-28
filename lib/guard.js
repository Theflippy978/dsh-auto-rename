/**
 * 标题生成防护：重试、输出预算、清洗与显示宽度硬上限，超长时让模型缩短一次。
 */

import {
  TITLE_ATTEMPTS,
  buildShortenPrompt,
  clampTitle,
  frameShorten,
  titleExceedsBudget,
  titleFromOutput,
  titleFromResponse
} from "./config.js";

/** 单次尝试的取消信号：上游取消与本尝试独立超时取先到者。 */
export function attemptSignal(upstream, timeoutMs) {
  const timer = AbortSignal.timeout(timeoutMs);
  return upstream === undefined ? timer : AbortSignal.any([upstream, timer]);
}

/** 用共享执行模块跑一次标题请求，返回解析后的标题、消息序号与模型。 */
async function executeTitle(deps, request, settings, signal, system, input, messageSeqs) {
  const mod = await deps.loadModule();
  const slot = deps.prepared?.slot;
  if (slot === undefined) throw new Error("session-title-llm: prepared.slot is required");
  const execution = mod.resolveSessionTitleLlmConfig({
    maxInputBytes: settings.maxInputBytes,
    maxOutputTokens: deps.prepared?.maxTokens ?? settings.maxOutputTokens,
    timeoutMs: settings.timeoutMs
  });
  const response = await mod.executeSessionTitleLlm(
    deps.ctx,
    execution,
    { ...request, signal },
    deps.titleProvider,
    { slot, system, input, messageSeqs }
  );
  return {
    title: titleFromResponse(response),
    messageSeqs,
    model: response.model
  };
}

/**
 * 包装标题生成函数，补上重试、预算控制与输出加固。
 *
 * 生成函数返回 { title, messageSeqs, model }；每次尝试用满额超时，
 * 避免重试只剩剩余时间。
 */
export async function guardedGenerate(generate, request, deps) {
  const settings = deps.getConfig();
  const prepared = deps.prepared;
  const attempts = Math.min(TITLE_ATTEMPTS, 1 + Math.max(0, settings.retryCount ?? 0));
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt++) {
    const signal = attemptSignal(request.signal, settings.timeoutMs);
    const attemptRequest = { ...request, signal };
    try {
      const result = attempt === 0
        ? await generate(attemptRequest)
        : await executeTitle(
          deps,
          request,
          settings,
          signal,
          prepared.system,
          prepared.input,
          prepared.messageSeqs
        );
      const raw = titleFromOutput(result.title);
      let title = clampTitle(raw, settings.targetCjkCharacters);
      if (titleExceedsBudget(raw, settings.targetCjkCharacters) && signal.aborted !== true) {
        const shortened = await shortenTitle(deps, request, settings, prepared.messageSeqs, raw);
        if (shortened !== undefined) title = shortened;
      }
      return {
        title,
        messageSeqs: result.messageSeqs,
        ...result.model === undefined ? {} : { model: result.model }
      };
    } catch (error) {
      lastError = error;
      if (request.signal?.aborted === true || attempt === attempts - 1) throw error;
    }
  }
  throw lastError;
}

/** 超长标题的一次缩短重试：失败或仍超预算时返回 undefined，沿用硬截断结果。 */
async function shortenTitle(deps, request, settings, messageSeqs, raw) {
  if (messageSeqs.length === 0) return undefined;
  try {
    const result = await executeTitle(
      deps,
      request,
      settings,
      attemptSignal(request.signal, settings.timeoutMs),
      buildShortenPrompt(settings),
      frameShorten(raw),
      messageSeqs
    );
    if (titleExceedsBudget(result.title, settings.targetCjkCharacters)) return undefined;
    return clampTitle(result.title, settings.targetCjkCharacters);
  } catch {
    return undefined;
  }
}
