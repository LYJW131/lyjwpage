import assert from "node:assert/strict";
import test from "node:test";

import { formatModelName } from "./model-name.ts";

test("SWE 与缩写模型名用空格分隔且连字符版本号合并为小数", () => {
  const cases: Array<[string, string]> = [
    ["swe-2-1", "SWE 2.1"],
    ["swe-2.1", "SWE 2.1"],
    ["swe-2-1-max", "SWE 2.1 Max"],
    ["swe-2-max", "SWE 2 Max"],
    ["swe-2", "SWE 2"],
    ["glm-5.3-flashx", "GLM 5.3 Flashx"],
    ["glm-4-7", "GLM 4.7"],
    ["gpt-oss-120b", "GPT OSS 120b"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(formatModelName(input), expected, input);
  }
});

test("Claude、GPT 与其他主流模型名保持一致格式", () => {
  const cases: Array<[string, string]> = [
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-opus-5", "Claude Opus 5"],
    ["claude-fable-5-1-thinking", "Claude Fable 5.1 Thinking"],
    ["gpt-6.3-astra", "GPT 6.3 Astra"],
    ["gpt-6-2-astra", "GPT 6.2 Astra"],
    ["gpt-5.5", "GPT 5.5"],
    ["gemini-4-neon", "Gemini 4 Neon"],
    ["gemini-3.8-flash", "Gemini 3.8 Flash"],
    ["gemini-3-5-flash", "Gemini 3.5 Flash"],
    ["grok-4.7-build-fast", "Grok 4.7 Build Fast"],
    ["mimo-v2.5", "Mimo V2.5"],
    ["", ""],
  ];
  for (const [input, expected] of cases) {
    assert.equal(formatModelName(input), expected, input);
  }
});

test("日期后缀与前导零数字不被误拼成小数版本号", () => {
  const cases: Array<[string, string]> = [
    ["claude-haiku-4-5-20251001", "Claude Haiku 4.5 20251001"],
    ["gpt-4-0613", "GPT 4 0613"],
    ["model-2026-04-15", "Model 2026 04 15"],
    ["model-2026-12-14", "Model 2026 12 14"],
  ];
  for (const [input, expected] of cases) {
    assert.equal(formatModelName(input), expected, input);
  }
});
