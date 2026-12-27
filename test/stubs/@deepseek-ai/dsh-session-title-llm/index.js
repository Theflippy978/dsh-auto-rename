// 测试替身：只为验证 host 半边的调用接线。
//
// 形状对齐被替身依赖的接口：resolveSessionTitleLlmConfig 只认 3 个执行控制键，
// executeSessionTitleLlm 的 prepared 需要 slot/system/input/messageSeqs，
// 返回 { blocks, finish, model }。

export function bindSessionTitleModel(ctx, page = "builtin") {
  if (Array.isArray(ctx.__slotBinds)) ctx.__slotBinds.push(page);
  return {
    async resolve(primary) {
      if (typeof ctx.__testSlotResolve === "function") return ctx.__testSlotResolve(primary);
      if (primary && typeof primary === "object" && primary.provider && primary.model) {
        return { route: { provider: primary.provider, model: primary.model }, configure: (controls) => controls };
      }
      throw new Error("auxiliary-model: no primary route available");
    }
  };
}

export function resolveSessionTitleLlmConfig(value) {
  const keys = new Set(["maxInputBytes", "maxOutputTokens", "timeoutMs"]);
  for (const key of Object.keys(value ?? {})) {
    if (key === "provider" || key === "model") {
      throw new Error("Move provider and model into config.model in the auxiliary-model-session-title entry.");
    }
    if (!keys.has(key)) throw new Error(`session-title-llm: unknown config key "${key}"`);
  }
  for (const key of keys) {
    if (!Number.isInteger(value?.[key]) || value[key] <= 0) {
      throw new Error(`session-title-llm: ${key} must be a positive integer`);
    }
  }
  return { ...value };
}

export async function executeSessionTitleLlm(ctx, config, request, titleProvider, prepared) {
  if (prepared?.slot === undefined || typeof prepared.slot.resolve !== "function") {
    throw new Error("session-title-llm: prepared.slot is required");
  }
  if (request.signal?.aborted !== true) {
    const selection = await prepared.slot.resolve(request.route, request.signal);
    if (typeof ctx.__testTitleGeneration === "function") {
      return ctx.__testTitleGeneration({ config, request, prepared, titleProvider, selection });
    }
    return {
      blocks: [{ type: "text", text: `stub:${prepared.messageSeqs.length}:${selection.route.provider}/${selection.route.model}` }],
      finish: { kind: "stop" },
      model: selection.route
    };
  }
  return { blocks: [], finish: { kind: "aborted" }, model: null };
}
