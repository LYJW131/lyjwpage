const MODEL_NAME_ACRONYMS = new Set(["gpt", "swe", "glm", "oss"]);
const VERSION_BASE = /^(?:0|[1-9]\d?)(?:\.(?:0|[1-9]\d?))*$/;
const VERSION_MINOR = /^(?:0|[1-9]\d?)$/;
const YEAR_PART = /^\d{4}$/;

function capitalize(part: string) {
  return part ? `${part[0].toUpperCase()}${part.slice(1)}` : part;
}

function formatPart(part: string) {
  return MODEL_NAME_ACRONYMS.has(part.toLowerCase()) ? part.toUpperCase() : capitalize(part);
}

export function formatModelName(model: string): string {
  if (!model) return model;
  const parts: string[] = [];
  for (const raw of model.split("-")) {
    const prev = parts.at(-1);
    const beforePrev = parts.at(-2);
    // 跳过 YYYY-MM-DD 中的月日段，避免把日期拼成小数版本号。
    if (
      prev !== undefined &&
      VERSION_BASE.test(prev) &&
      VERSION_MINOR.test(raw) &&
      (beforePrev === undefined || !YEAR_PART.test(beforePrev))
    ) {
      parts[parts.length - 1] = `${prev}.${raw}`;
    } else {
      parts.push(formatPart(raw));
    }
  }
  return parts.join(" ");
}
