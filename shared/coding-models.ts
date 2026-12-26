export const HIDDEN_CODING_MODELS: ReadonlySet<string> = new Set(["", "unknown", "codex-auto-review", "<synthetic>"]);

// 上下文档位标记（`claude-opus-5-5[1m]`）与思考档位后缀（`gemini-4-neon-high`）不是另一个模型，合计与排名并进基础名。
const CONTEXT_MARKER = /\[\d+[km]\]$/i;
const THINKING_SUFFIX = /-(?:low|medium|high|xhigh)(?=-fast$|$)/i;

export function codingModelName(model: string): string {
  return model.replace(CONTEXT_MARKER, "").replace(THINKING_SUFFIX, "");
}

export function isVisibleCodingModel(model: string | null | undefined): model is string {
  return typeof model === "string" && !HIDDEN_CODING_MODELS.has(model);
}
