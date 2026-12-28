/**
 * 纯逻辑层：配置合并、源消息挑选、标题解析、显示宽度约束与提示词拼装。
 *
 * 本文件不导入任何依赖，便于独立验证。
 */

export const NS = "dsh-auto-rename";

/** 注册的标题提供方标识，同时写入标题来源标记。 */
export const PROVIDER_ID = NS;

/** 单次命名最多尝试次数（含首次）。 */
export const TITLE_ATTEMPTS = 2;

/** 未指定推理档位时的取值。 */
export const AUTO_EFFORT = "auto";

/** 推理预算下限，为答案在思考之外留出余量。 */
export const REASONING_TOKEN_FLOOR = 4096;

/** 默认参数。 */
export const DEFAULTS = Object.freeze({
  autoRenameEnabled: true,
  modelSource: "primary",
  provider: "",
  model: "",
  targetCjkCharacters: 12,
  maxInputBytes: 4096,
  maxOutputTokens: 256,
  timeoutMs: 60000,
  suggestionCount: 3,
  allowUnlock: true,
  retryCount: 1,
  reasoningEffort: AUTO_EFFORT
});

/** 表示「关闭推理」的档位标识，只在模型声明的档位列表里匹配。 */
const OFF_EFFORT_IDS = Object.freeze(["off", "none"]);

/** 判断生效档位是否为「不思考」。 */
function isReasoningOff(modelInfo, effort) {
  if (typeof effort !== "string") return false;
  if (!OFF_EFFORT_IDS.includes(effort)) return false;
  const ids = (Array.isArray(modelInfo?.reasoning?.efforts) ? modelInfo.reasoning.efforts : [])
    .map((entry) => entry?.id)
    .filter((id) => typeof id === "string");
  return ids.includes(effort);
}

/** 选择本次调用要发送的推理档位；返回 undefined 表示不发送该参数。 */
export function pickReasoningEffort(modelInfo, mode = AUTO_EFFORT) {
  const efforts = Array.isArray(modelInfo?.reasoning?.efforts) ? modelInfo.reasoning.efforts : [];
  if (efforts.length === 0) return undefined;
  const ids = efforts.map((effort) => effort?.id).filter((id) => typeof id === "string");
  if (typeof mode === "string" && mode !== AUTO_EFFORT && ids.includes(mode)) return mode;
  for (const offId of OFF_EFFORT_IDS) if (ids.includes(offId)) return offId;
  return efforts[0]?.id;
}

/** 计算本次调用使用的 maxTokens；推理未被关闭时抬到下限。 */
export function reasoningBudget(modelInfo, maxOutputTokens, mode = AUTO_EFFORT) {
  const effort = pickReasoningEffort(modelInfo, mode);
  if (isReasoningOff(modelInfo, effort)) return maxOutputTokens;
  if (effort === undefined && modelInfo !== undefined) return maxOutputTokens;
  return Math.max(maxOutputTokens, REASONING_TOKEN_FLOOR);
}

/** 供设置面板显示的推理能力报告。 */
export function describeReasoning(modelInfo, maxOutputTokens, mode = AUTO_EFFORT) {
  const efforts = Array.isArray(modelInfo?.reasoning?.efforts) ? modelInfo.reasoning.efforts : [];
  const ids = efforts.map((effort) => effort?.id).filter((id) => typeof id === "string");
  const effort = pickReasoningEffort(modelInfo, mode) ?? null;
  return {
    known: modelInfo !== undefined,
    efforts: ids,
    defaultEffort: modelInfo?.reasoning?.defaultEffort,
    requested: typeof mode === "string" && mode !== "" ? mode : AUTO_EFFORT,
    effort,
    off: isReasoningOff(modelInfo, effort),
    maxOutputTokens: reasoningBudget(modelInfo, maxOutputTokens, mode)
  };
}

/** 取出 volatile 字段的真实值。 */
export function readVolatile(field) {
  if (field === undefined || field === null) return undefined;
  if (typeof field === "object" && typeof field.get === "function") return field.get();
  return field;
}

/** 一个英文词按 5 个字符加 1 个空格估算，占 6 个半角单位。 */
const AVERAGE_WORD_UNITS = 6;

/** 标题的显示宽度预算（半角单位）。 */
export function titleWidthUnits(maxCjkCharacters = DEFAULTS.targetCjkCharacters) {
  return maxCjkCharacters * 2;
}

/** 合并默认值与当前配置；volatile 字段先解包。 */
export function resolveConfig(raw) {
  const merged = { ...DEFAULTS };
  for (const [key, value] of Object.entries(raw ?? {})) {
    const unwrapped = readVolatile(value);
    if (unwrapped !== undefined) merged[key] = unwrapped;
  }
  const hasProvider = typeof merged.provider === "string" && merged.provider.trim() !== "";
  const hasModel = typeof merged.model === "string" && merged.model.trim() !== "";
  if (hasProvider !== hasModel) {
    throw new Error(`${NS}: provider and model must be configured together`);
  }
  const modelSource = merged.modelSource === "auxiliary" ? "auxiliary" : hasProvider ? "custom" : "primary";
  return {
    ...merged,
    modelSource,
    route: modelSource === "custom" ? { provider: merged.provider.trim(), model: merged.model.trim() } : undefined,
    targetWords: Math.max(1, Math.floor(titleWidthUnits(merged.targetCjkCharacters) / AVERAGE_WORD_UNITS))
  };
}

/** 取最近 count 条非空人类消息，每条按字节预算裁剪。 */
export function pickRecentMessages(messages, count = 3, maxInputBytes = DEFAULTS.maxInputBytes) {
  const rows = (Array.isArray(messages) ? messages : []).filter(
    (row) => row && typeof row.text === "string" && row.text.trim() !== ""
  );
  const total = Number.isFinite(count) && count > 0 ? Math.floor(count) : 3;
  const budget = rowBudget(maxInputBytes, total);
  return rows.slice(-total).map((row) => clipToBytes(row, budget));
}

/** 按实际 JSON 拼帧字节数裁剪每条源消息的文本，保留条数、顺序与 seq。 */
export function clipMessagesToBytes(messages, maxInputBytes = DEFAULTS.maxInputBytes) {
  const rows = Array.isArray(messages) ? messages : [];
  if (rows.length === 0) return rows;
  const encoder = new TextEncoder();
  const header = encoder.encode('Update the session title from this JSON object:\n{"currentTitle":"","messages":[]}').length;
  const target = Math.max(64, maxInputBytes - header - 80);
  const framedBytes = (out) => encoder.encode(
    JSON.stringify(out.map((row) => ({ seq: row.seq, text: row.text })))
  ).length;
  let budget = Math.max(16, Math.floor(target / rows.length));
  let out = rows.map((row) => clipToBytes(row, budget));
  while (framedBytes(out) > target && budget > 8) {
    budget = Math.floor(budget * 0.8);
    out = rows.map((row) => clipToBytes(row, budget));
  }
  return out;
}

/** 单条消息的字节预算，预留结构开销并抵消 JSON 转义膨胀。 */
function rowBudget(maxInputBytes, rows) {
  return Math.max(64, Math.floor((maxInputBytes - 256) / rows / 2));
}

/** 按 UTF-8 字节数裁剪消息文本，seq 保持不变。 */
function clipToBytes(row, budget) {
  const bytes = new TextEncoder();
  if (bytes.encode(row.text).length <= budget) return row;
  let text = row.text;
  while (text.length > 0 && bytes.encode(text).length > budget) text = text.slice(0, -Math.ceil(text.length / 10));
  return { seq: row.seq, text };
}

// 匹配 emoji 主体、区域指示符、变体选择符、ZWJ 与 keycap；按码点匹配，不切碎代理对。
const EMOJI = /[\p{Extended_Pictographic}\p{Regional_Indicator}\uFE0F\u200D\u20E3]/gu;

/** 剥掉文本里的 emoji 与图形符号。 */
export function stripEmoji(text) {
  return String(text ?? "").replace(EMOJI, "");
}

/** 整行被星号包裹的 Markdown 强调。 */
const EMPHASIS_WRAPPER = /^(?<marker>\*{1,3})(?<inner>\S(?:.*\S)?)\k<marker>$/u;

/** 从模型输出中取标题：取第一个非空行，剥掉整行包裹的星号强调与 emoji。 */
export function titleFromOutput(text) {
  const line = String(text ?? "").split(/\r?\n/u).map((item) => item.trim()).find((item) => item.length > 0) ?? "";
  const groups = EMPHASIS_WRAPPER.exec(line)?.groups;
  const marker = groups?.marker;
  const inner = groups?.inner;
  const title = marker === undefined || inner === undefined || inner.includes(marker) ? line : inner;
  return stripEmoji(title).trim();
}

/** 从执行层返回值中提取标题，拒绝非文本或预算耗尽的结束原因。 */
export function titleFromResponse(response) {
  const finish = response?.finish?.kind;
  if (finish === "tool-calls") throw new Error("session-title-llm: title output must contain text only");
  if (finish === "max-tokens") throw new Error("session-title-llm: title output reached maxOutputTokens");
  if (finish !== "stop") throw new Error(`session-title-llm: unexpected finish "${String(finish)}"`);
  const blocks = Array.isArray(response.blocks) ? response.blocks : [];
  if (blocks.some((block) => block?.type === "tool-call")) {
    throw new Error("session-title-llm: title output must contain text only");
  }
  const text = blocks.filter((block) => block?.type === "text").map((block) => block.text).join(" ");
  const title = titleFromOutput(text);
  if (title.length === 0) throw new Error("session-title-llm: title model produced no text");
  return title;
}

/** 单个中日韩字符占 2 个半角单位，其余字符（含空格）占 1 个。 */
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\u3000-\u303f\uff00-\uffef]/;

/** 累计显示宽度，返回第一个超出预算的字符下标；整段在预算内时返回 -1。 */
function overflowIndex(title, budget) {
  let used = 0;
  for (let index = 0; index < title.length; index++) {
    used += CJK.test(title[index]) ? 2 : 1;
    if (used > budget) return index;
  }
  return -1;
}

/** 判断标题是否超出显示宽度预算，不截断。 */
export function titleExceedsBudget(title, maxCjkCharacters = DEFAULTS.targetCjkCharacters) {
  if (typeof title !== "string" || title === "") return false;
  return overflowIndex(title, titleWidthUnits(maxCjkCharacters)) >= 0;
}

/** 按显示宽度硬截断标题，超出时优先回退到空格边界，避免切坏拉丁词。 */
export function clampTitle(title, maxCjkCharacters = DEFAULTS.targetCjkCharacters) {
  if (typeof title !== "string" || title === "") return title;
  const cut = overflowIndex(title, titleWidthUnits(maxCjkCharacters));
  if (cut < 0) return title;
  let head = title.slice(0, cut);
  if (!CJK.test(title[cut]) && !/\s/.test(title[cut])) {
    const lastSpace = head.lastIndexOf(" ");
    if (lastSpace > 0) head = head.slice(0, lastSpace);
  }
  return head.replace(/[\s，。、；：,.;:!?]+$/, "");
}

/** 命名提示词：只返回一行标题，长度是软约束，含既有标题时的稳定性规则。 */
export function buildSystemPrompt(config = DEFAULTS, hasCurrentTitle = false) {
  return [
    "Create a concise title for an AI coding-assistant session from the supplied human messages.",
    "Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
    "Do not include emojis, pictographs, or decorative symbols in the title.",
    "Use the language of the messages.",
    `Aim for about ${config.targetWords} words in non-CJK languages or ${config.targetCjkCharacters} CJK characters.`,
    "If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining.",
    ...(hasCurrentTitle
      ? [
          "An existing title is supplied as currentTitle. Compare it against the topic of the messages below, not against an earlier version of the title.",
          'If the messages stay on the same topic — follow-up questions, added detail, acknowledgements such as "thanks", and requests to continue — return it exactly unchanged; do not reword, polish, or swap in synonyms.',
          "If the messages introduce a different or expanded topic, task, or problem that the current title no longer describes, write a new title that names the current topic. Do not keep a title that has become inaccurate.",
          "Decide only from the messages supplied now: a title that still fits is kept byte-for-byte, one that no longer fits is replaced even if it was accurate earlier."
        ]
      : [])
  ].join("\n");
}

/** 超长标题的缩短重试提示词：要求保留语义并压到预算内。 */
export function buildShortenPrompt(config = DEFAULTS) {
  return [
    "A session title was generated but it is too long for the interface.",
    `Rewrite the same title to fit within ${config.targetCjkCharacters} CJK characters (or ${titleWidthUnits(config.targetCjkCharacters)} half-width units); 1 CJK character counts as 2 units.`,
    "Keep the meaning and the topic exactly; only make it shorter. Do not introduce new information.",
    "Do not include emojis, pictographs, or decorative symbols in the title.",
    "Return only the shortened title on one line, in plain text of natural language, with no quotes, prefix, explanation, Markdown, or code."
  ].join("\n");
}

/** 缩短重试的输入：只回显标题本身，不带消息，避免改动话题。 */
export function frameShorten(title) {
  return `Shorten this session title to the required length:\n${title}`;
}

/** 把消息装进 JSON 再交给模型，使消息文本无法伪造结构分隔符。 */
export function frameMessages(messages, currentTitle) {
  if (currentTitle !== undefined) {
    return `Update the session title from this JSON object:\n${JSON.stringify({ currentTitle, messages })}`;
  }
  return `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages)}`;
}
