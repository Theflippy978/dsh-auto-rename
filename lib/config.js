/**
 * 纯逻辑层：配置合并、源消息挑选与标题解析。
 *
 * 本文件不导入任何依赖，便于独立验证。
 */

export const NS = "dsh-auto-rename";

/** 建议请求的提供方标识，写入标题请求审计记录。 */
export const PROVIDER_ID = NS;

/**
 * 建议请求的输出上限。
 *
 * 推理模型的思考与答案共享预算，按上限留出余量。
 */
export const SUGGEST_MAX_OUTPUT_TOKENS = 4096;

/** 提示词里的目标长度：中日韩字数。软约束，输出不截断。 */
export const SUGGEST_TARGET_CJK_CHARACTERS = 12;

/** 英文目标词数，按宽度预算与每词 6 个半角单位折算。 */
export const SUGGEST_TARGET_WORDS = 4;

/** 默认参数。 */
export const DEFAULTS = Object.freeze({
  maxInputBytes: 4096,
  timeoutMs: 60000,
  suggestionCount: 3,
  allowUnlock: true
});

/**
 * 取出 volatile 字段的真实值。
 *
 * volatile 字段在运行时是带 .get() 的引用对象，直接读会得到容器而非值。
 * 有 .get() 就取返回值；普通值原样返回。
 */
export function readVolatile(field) {
  if (field === undefined || field === null) return undefined;
  if (typeof field === "object" && typeof field.get === "function") return field.get();
  return field;
}

/**
 * 合并默认值与当前配置。
 *
 * volatile 字段先解包；未设置的字段不覆盖默认值。
 */
export function resolveConfig(raw) {
  const merged = { ...DEFAULTS };
  for (const [key, value] of Object.entries(raw ?? {})) {
    const unwrapped = readVolatile(value);
    if (unwrapped !== undefined) merged[key] = unwrapped;
  }
  return merged;
}

/**
 * 取最近 count 条非空人类消息。
 *
 * 从最新往前取，再翻回时间顺序。每条按字节预算裁剪，
 * 使拼帧后的 JSON 长度不超过 maxInputBytes。
 */
export function pickRecentMessages(messages, count = 3, maxInputBytes = DEFAULTS.maxInputBytes) {
  const rows = (Array.isArray(messages) ? messages : []).filter(
    (row) => row && typeof row.text === "string" && row.text.trim() !== ""
  );
  const total = Number.isFinite(count) && count > 0 ? Math.floor(count) : 3;
  const budget = rowBudget(maxInputBytes, total);
  return rows.slice(-total).map((row) => clipToBytes(row, budget));
}

/**
 * 计算单条消息的字节预算。
 *
 * 预留 256 字节给帧的固定前缀与 JSON 结构，再除以 2 抵消
 * JSON.stringify 对换行、引号等字符转义时的膨胀。
 */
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

/**
 * 从模型输出中取标题：取第一个非空行，剥掉整行包裹的星号强调。
 *
 * 只取第一行，模型可能把解释写在标题之后。
 * 返回前剥掉 emoji 与首尾空白。
 */
export function titleFromOutput(text) {
  const line = String(text ?? "").split(/\r?\n/u).map((item) => item.trim()).find((item) => item.length > 0) ?? "";
  const groups = EMPHASIS_WRAPPER.exec(line)?.groups;
  const marker = groups?.marker;
  const inner = groups?.inner;
  const title = marker === undefined || inner === undefined || inner.includes(marker) ? line : inner;
  return stripEmoji(title).trim();
}

/**
 * 从执行层返回值中提取标题。
 *
 * 返回值形如 { blocks, finish, model }。只接受正常 stop 且不含 tool-call 的结果，
 * 其余情况抛错交给上层记录。
 */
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

/** 拼装建议候选的提示词：只返回一行标题，目标长度仅作提示。 */
export function buildSystemPrompt() {
  return [
    "Create a concise title for an AI coding-assistant session from the supplied human messages.",
    "Return only the title on one line, **in plain text of natural language**, with no quotes, prefix, explanation, Markdown, XML, or terminal control codes. No code is allowed.",
    "Do not include emojis, pictographs, or decorative symbols in the title.",
    "Use the language of the messages.",
    `Aim for about ${SUGGEST_TARGET_WORDS} words in non-CJK languages or ${SUGGEST_TARGET_CJK_CHARACTERS} CJK characters.`,
    "If the messages give little to name, still return a short best-effort title, such as Greeting, instead of explaining."
  ].join("\n");
}

/** 把消息装进 JSON 再交给模型，使消息文本无法伪造结构分隔符。 */
export function frameMessages(messages) {
  return `Generate the session title from this JSON array of human messages:\n${JSON.stringify(messages)}`;
}
