/**
 * 离线验证 cordis.patch.yml 的组合结果。
 *
 * 提取 patch 应用的等价逻辑离线验证，避免引入完整启动链依赖。
 *
 * 断言：
 *  1. 内置的 session-title-llm 行保持启用（自动命名由官方提供方负责）
 *  2. 本插件行被插入，且 inject 声明完整
 *  3. 没有误伤其他行
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, "..");

// ---- applyEntryPatches 的等价实现 ----
function applyEntryPatches(data, patches, warn = () => {}) {
  if (!patches?.length) return [...data];
  data = structuredClone(data);
  const entryMap = new Map();
  const buildMap = (entries) => {
    for (const entry of entries) {
      if (entry.id) entryMap.set(entry.id, entry);
      if (entry.group && Array.isArray(entry.config)) buildMap(entry.config);
    }
  };
  buildMap(data);
  for (const patch of patches) {
    const { id, insert, name, ...overrides } = patch;
    if (insert) {
      if (id) {
        const target = entryMap.get(id);
        if (!target) {
          warn("patch insert: entry not found", id);
          continue;
        }
        if (!target.group) {
          warn("patch insert: entry is not a group", id);
          continue;
        }
        if (!Array.isArray(target.config)) target.config = [];
        target.config.push(...insert);
      } else data.push(...insert);
      buildMap(insert);
      continue;
    }
    if (!id) continue;
    const target = entryMap.get(id);
    if (!target) {
      warn("patch: entry not found", id);
      continue;
    }
    if (name && name !== target.name) {
      warn("patch: name mismatch", id);
      continue;
    }
    for (const [key, value] of Object.entries(overrides)) {
      if (key === "id") continue;
      target[key] = value;
    }
  }
  return data;
}

// ---- 读 patch 用 yaml 解析 ----
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const YAML = require("yaml");

const patchText = readFileSync(join(repo, "cordis.patch.yml"), "utf8");
const patches = YAML.parse(patchText);

assert.ok(Array.isArray(patches), "cordis.patch.yml must be a top-level array");
assert.ok(patches.length >= 1, `expected >= 1 patch entry, parsed ${patches.length}`);
assert.ok(Array.isArray(patches[0].insert), "first patch must be an insert");

// ---- 宿主原始行，仅保留本测试关心的两条 ----
const baseRows = [
  { id: "session-title", name: "@deepseek-ai/dsh-session-title", config: { fallbackMaxWords: 5, fallbackMaxBytes: 40, maxTitleBytes: 80 } },
  { id: "session-title-llm", name: "@deepseek-ai/dsh-session-title-first-prompt-llm", config: { targetWords: 5, targetCjkCharacters: 10, maxInputBytes: 4096, maxOutputTokens: 4096, timeoutMs: 60000 } },
  { id: "user-questions", name: "@deepseek-ai/dsh-user-questions" }
];

const warnings = [];
const composed = applyEntryPatches(baseRows, patches, (...args) => warnings.push(args.join(" ")));
assert.deepEqual(warnings, [], `patch must apply cleanly, got: ${warnings.join(" | ")}`);

const byId = new Map(composed.filter((row) => row.id).map((row) => [row.id, row]));

// 1. 内置 provider 保持启用：自动命名由官方提供方负责
const llmRow = byId.get("session-title-llm");
assert.ok(llmRow, "session-title-llm row must still exist");
assert.equal(llmRow.disabled, undefined, "session-title-llm must stay enabled, the built-in provider owns automatic naming");
assert.equal(llmRow.config.maxOutputTokens, 4096, "the built-in row config is untouched");

// 2. 本插件行被插入
const own = byId.get("dsh-auto-rename");
assert.ok(own, "dsh-auto-rename row must be inserted");
assert.equal(own.name, "dsh-auto-rename");
assert.deepEqual(
  own.inject,
  ["sessionTitle", "llm", "sessions", "webServer"],
  "the row must declare the host services it injects"
);

// 3. 没有误伤其他行
assert.equal(byId.get("session-title").disabled, undefined, "session-title must stay enabled");
assert.equal(byId.get("user-questions").disabled, undefined, "unrelated rows must stay untouched");
assert.equal(composed.length, baseRows.length + 1, "exactly one row added");

// 4. 包内声明的 patch 路径与文件确实存在
const pkg = JSON.parse(readFileSync(join(repo, "package.json"), "utf8"));
assert.equal(pkg.dsh.bundle.patch, "./cordis.patch.yml");
assert.ok(pkg.dsh.client.inject.includes("@deepseek-ai/dsh-client-ui-conversation"));

console.log("patch ok: session-title-llm stays enabled, dsh-auto-rename inserted, no collateral damage");
