import { object } from "@shared/json";

export function codingForModel(raw: unknown, detail: "summary" | "full"): unknown {
  if (detail === "full") return raw;
  const envelope = object(raw);
  const data = envelope ? object(envelope.data) : null;
  if (!envelope || !data || !Array.isArray(data.agents)) return raw;
  return {
    ...envelope,
    data: {
      ...data,
      // recentDays 仅用于前端柱状图，摘要模式省掉以防多代理响应超长截断靠后的代理（detail="full" 保留）。
      agents: data.agents.map((entry) => {
        const record = object(entry);
        if (!record) return entry;
        const copy = { ...record };
        delete copy.recentDays;
        return copy;
      }),
    },
  };
}
